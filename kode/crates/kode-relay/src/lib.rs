//! Multi-account relay between kode desktops and their owners' phones.
//!
//! Unlike `kode-sync-server`, no session content is persisted: session lists
//! are the desktop's last hello snapshot, history is fetched from the desktop
//! on demand, and the desktop uploads only while a phone is viewing it. Only
//! account sign-in sessions ([`session`]) live in a database. Every request
//! is bound to the tenant named by its verified token's `sub`.

use std::{
    collections::HashMap,
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use axum::{
    extract::DefaultBodyLimit,
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{delete, get, post, put},
    Json, Router,
};
use parking_lot::Mutex;
use serde_json::{json, Value};
use tower_http::trace::TraceLayer;

mod agent;
mod pa;
pub mod identity;
mod mobile;
pub mod palm;
mod peer;
mod persistence;
mod qr;
pub mod palmx;
pub mod session;
mod setup;
mod tenant;

#[cfg(test)]
mod tests;

use identity::{IdentityVerifier, VerifyError};
use tenant::Tenant;

pub const DEVICE_HEADER: &str = "X-Kode-Device";
const MAX_TEXT_BYTES: usize = 64 * 1024;

#[derive(Debug, Clone)]
pub struct RelayTimings {
    /// Lifetime of a dispatched command before the desktop must reject it.
    pub command_ttl: Duration,
    /// How long a phone waits for a desktop setup/history reply.
    pub setup_timeout: Duration,
    /// Streaming stays on this long after the last REST call or socket close.
    pub viewer_lease: Duration,
    /// How long a list request waits for a freshly enabled desktop snapshot.
    pub snapshot_wait: Duration,
    /// Open sockets re-check their token this often; expiry closes them.
    pub reverify_interval: Duration,
    /// Periodic `stream.heartbeat` cadence carrying the latest monotonic seq.
    pub heartbeat_interval: Duration,
    /// Command receipts stay visible in history this long after settling.
    pub receipt_ttl: Duration,
    /// Session-create idempotency receipts are kept this long.
    pub create_ttl: Duration,
    pub sweep_interval: Duration,
    /// Offline desktops are forgotten after this long without a connection.
    pub offline_device_ttl: Duration,
}

impl Default for RelayTimings {
    fn default() -> Self {
        Self {
            command_ttl: Duration::from_secs(30),
            setup_timeout: Duration::from_secs(50),
            viewer_lease: Duration::from_secs(60),
            snapshot_wait: Duration::from_secs(5),
            reverify_interval: Duration::from_secs(300),
            heartbeat_interval: Duration::from_secs(15),
            receipt_ttl: Duration::from_secs(300),
            create_ttl: Duration::from_secs(600),
            sweep_interval: Duration::from_secs(5),
            offline_device_ttl: Duration::from_secs(24 * 3600),
        }
    }
}

#[derive(Clone)]
pub struct RelayState {
    inner: Arc<Inner>,
}

struct Inner {
    verifier: Arc<dyn IdentityVerifier>,
    /// Published by healthz so clients sign in where the relay verifies.
    issuer: Option<String>,
    /// PalmX palm-scan sign-in; absent when the relay has no PalmX keys.
    palmx: Option<palmx::Palmx>,
    /// Kode's own 1:N palm sign-in through the H5 SDK.
    palm: Option<palm::Palm>,
    /// Relay-issued per-device sessions; absent without a session secret,
    /// and then clients keep the provider's tokens.
    sessions: Option<session::Sessions>,
    timings: RelayTimings,
    qr: Mutex<qr::Handoffs>,
    state_db: Option<Arc<persistence::StateDb>>,
    tenants: Mutex<HashMap<String, Arc<Mutex<Tenant>>>>,
}

/// An authenticated request. `tenant` is the only state it can reach.
#[derive(Clone)]
pub(crate) struct Caller {
    pub(crate) user_id: String,
    /// Set when the token is a relay session's.
    pub(crate) session_id: Option<String>,
    pub(crate) token: String,
    pub(crate) tenant: Arc<Mutex<Tenant>>,
    state_db: Option<Arc<persistence::StateDb>>,
}

impl Caller {
    fn persist_device(
        &self,
        id: &str,
        device: &tenant::Device,
        expected_epoch: u64,
    ) -> Result<(), ApiError> {
        if let Some(db) = &self.state_db {
            db.save(&self.user_id, id, device, expected_epoch)
                .map_err(|error| {
                    tracing::error!(%error, "relay state write failed");
                    ApiError::Unavailable
                })?;
        }
        Ok(())
    }
}

impl RelayState {
    pub fn new(verifier: Arc<dyn IdentityVerifier>, timings: RelayTimings) -> Self {
        Self {
            inner: Arc::new(Inner {
                verifier,
                issuer: None,
                palmx: None,
                palm: None,
                sessions: None,
                timings,
                qr: Default::default(),
                state_db: None,
                tenants: Mutex::new(HashMap::new()),
            }),
        }
    }

    /// Enables a durable device registry before the state is shared with the router.
    pub fn with_state_db(mut self, path: impl AsRef<std::path::Path>) -> anyhow::Result<Self> {
        let inner = Arc::get_mut(&mut self.inner)
            .ok_or_else(|| anyhow::anyhow!("relay state is already shared"))?;
        let (db, tenants) = persistence::StateDb::open(path.as_ref())?;
        inner.state_db = Some(Arc::new(db));
        inner.tenants = Mutex::new(tenants);
        Ok(self)
    }

    /// Must be called before the state is shared with the router.
    pub fn with_issuer(mut self, issuer: impl Into<String>) -> Self {
        Arc::get_mut(&mut self.inner)
            .expect("configure the relay before sharing its state")
            .issuer = Some(issuer.into());
        self
    }

    /// Must be called before the state is shared with the router.
    pub fn with_palmx(mut self, palmx: palmx::Palmx) -> Self {
        Arc::get_mut(&mut self.inner)
            .expect("configure the relay before sharing its state")
            .palmx = Some(palmx);
        self
    }

    /// Must be called before the state is shared with the router.
    pub fn with_palm(mut self, palm: palm::Palm) -> Self {
        Arc::get_mut(&mut self.inner)
            .expect("configure the relay before sharing its state")
            .palm = Some(palm);
        self
    }

    /// Must be called before the state is shared with the router.
    pub fn with_sessions(mut self, sessions: session::Sessions) -> Self {
        Arc::get_mut(&mut self.inner)
            .expect("configure the relay before sharing its state")
            .sessions = Some(sessions);
        self
    }

    pub(crate) fn sessions(&self) -> Option<&session::Sessions> {
        self.inner.sessions.as_ref()
    }

    pub(crate) fn palm(&self) -> Option<&palm::Palm> {
        self.inner.palm.as_ref()
    }

    pub(crate) fn palmx(&self) -> Option<&palmx::Palmx> {
        self.inner.palmx.as_ref()
    }

    pub(crate) fn timings(&self) -> &RelayTimings {
        &self.inner.timings
    }

    pub(crate) async fn authenticate(&self, headers: &HeaderMap) -> Result<Caller, ApiError> {
        let token = bearer(headers).ok_or(ApiError::Unauthorized)?;
        let identity = self.verify(&token).await?;
        let tenant = self
            .inner
            .tenants
            .lock()
            .entry(identity.user_id.clone())
            .or_default()
            .clone();
        Ok(Caller {
            user_id: identity.user_id,
            session_id: identity.session_id,
            token,
            tenant,
            state_db: self.inner.state_db.clone(),
        })
    }

    /// A relay session token, else a provider token.
    pub(crate) async fn verify(&self, token: &str) -> Result<identity::Identity, ApiError> {
        if let Some(result) = match self.sessions() {
            Some(sessions) => sessions.verify(token).await,
            None => None,
        } {
            return result;
        }
        self.verify_provider(token).await
    }

    pub(crate) async fn verify_provider(&self, token: &str) -> Result<identity::Identity, ApiError> {
        self.inner
            .verifier
            .verify(token)
            .await
            .map_err(|error| match error {
                VerifyError::Invalid => ApiError::Unauthorized,
                VerifyError::Unavailable => ApiError::Unavailable,
            })
    }

    /// Expires leases, command receipts and long-offline desktops.
    pub fn spawn_sweeper(&self) -> tokio::task::JoinHandle<()> {
        let state = self.clone();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(state.inner.timings.sweep_interval);
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                tick.tick().await;
                state.sweep(now_ms());
            }
        })
    }

    pub(crate) fn sweep(&self, now: u64) {
        let timings = &self.inner.timings;
        let receipt_ttl = timings.receipt_ttl.as_millis() as u64;
        let create_ttl = timings.create_ttl.as_millis() as u64;
        let offline_ttl = timings.offline_device_ttl.as_millis() as u64;
        let mut tenants = self.inner.tenants.lock();
        tenants.retain(|user, shared| {
            // A request that just authenticated holds this Arc and may be
            // about to add a device; dropping the entry now would strand
            // that device in a tenant no later request can reach.
            let in_use = Arc::strong_count(shared) > 1;
            let mut tenant = shared.lock();
            if let Some(db) = self.inner.state_db.as_deref() {
                if let Err(error) = pa::elect_online(db, user, &tenant, now as i64) {
                    tracing::warn!(%error, "PA timeout failover failed");
                }
            }
            tenant.devices.retain(|id, device| {
                device.apply_stream_gate(now);
                device.creates.retain(|_, receipt| receipt.created_ms + create_ttl > now);
                let state_db = self.inner.state_db.as_deref();
                let due = device.commands.values().any(|receipt| {
                    if receipt.is_pending() {
                        receipt.expires_at < now
                    } else {
                        receipt.updated_ms.saturating_add(receipt_ttl) <= now
                    }
                });
                if due {
                    let previous = state_db.map(|_| (device.commands.clone(), device.command_keys.clone()));
                    let mut expired = Vec::new();
                    device.commands.retain(|_, receipt| {
                        if !receipt.is_pending() {
                            return receipt.updated_ms.saturating_add(receipt_ttl) > now;
                        }
                        if receipt.expires_at < now {
                            receipt.status = "expired".into();
                            receipt.updated_ms = now;
                            receipt.envelope.ts = now;
                            receipt.envelope.payload =
                                json!({"command_id": receipt.envelope.payload["command_id"], "status": "expired", "error": "command expired"});
                            expired.push(receipt.envelope.clone());
                        }
                        true
                    });
                    let commands = &device.commands;
                    device.command_keys.retain(|_, id| commands.contains_key(id));
                    if let Some((db, (commands, keys))) = state_db.zip(previous) {
                        if let Err(error) = db.save(user, id, device, device.fencing_epoch) {
                            device.commands = commands;
                            device.command_keys = keys;
                            tracing::error!(%error, "relay receipt expiry write failed");
                            return true;
                        }
                    }
                    for envelope in expired {
                        let _ = device.bus.send(envelope);
                    }
                }
                if state_db.is_some() {
                    return true;
                }
                device.agent.is_some()
                    || device.ws_viewers > 0
                    || device.last_seen_ms + offline_ttl > now
            });
            in_use || !tenant.devices.is_empty()
        });
    }

    #[cfg(test)]
    pub(crate) fn tenant_count(&self) -> usize {
        self.inner.tenants.lock().len()
    }

    #[cfg(test)]
    pub(crate) fn tenant_for(&self, user_id: &str) -> Arc<Mutex<Tenant>> {
        self.inner
            .tenants
            .lock()
            .get(user_id)
            .cloned()
            .expect("tenant exists")
    }
}

pub fn build_router(state: RelayState) -> Router {
    Router::new()
        .route("/healthz", get(healthz))
        .route("/api/v1/pa/state", get(pa::state))
        .route("/api/v1/pa/threads/rotate", post(pa::rotate))
        .route("/api/v1/pa/runtime", axum::routing::put(pa::runtime))
        .route("/api/v1/pa/messages", post(pa::message))
        .route("/api/v1/pa/git", get(pa::documents).put(pa::documents))
        .route("/api/v1/pa/git/sync", post(pa::documents))
        .route("/api/v1/activity", get(setup::activity))
        .route("/api/v1/activity/act", post(setup::activity_act))
        .route("/api/v1/pa/decisions", get(pa::documents).post(pa::documents))
        .route("/api/v1/pa/config", get(pa::documents).put(pa::documents))
        .route("/api/v1/pa/files/:name", get(pa::documents).put(pa::documents))
        .route("/api/v1/pa/reflections", get(pa::documents))
        .route("/api/v1/pa/reflections/run", post(pa::documents))
        .route("/api/v1/pa/reflections/:date", get(pa::documents))
        .route("/api/v1/pa/document-sync", post(pa::document_sync).get(pa::document_versions))
        .route("/api/v1/pa/rehydrate",post(pa::restore))
        .route("/api/v1/pa/revisions", get(pa::revisions))
        .route("/api/v1/pa/revisions/:id/revert", post(pa::revert_revision))
        .route("/api/v1/pa/proposals", get(pa::proposals))
        .route("/api/v1/pa/proposals/sync", put(pa::sync_proposal))
        .route("/api/v1/pa/proposals/:id/review", post(pa::review))
        .route("/api/v1/pa/profile", get(pa::profile).put(pa::update_profile))
        .route("/api/v1/pa/profile/episodes", delete(pa::delete_episodes))
        .route("/api/v1/pa/profile/episodes/:id", delete(pa::delete_episode))
        .route("/api/v1/healthz", get(healthz))
        .route("/api/v1/agent/ws", get(agent::upgrade))
        .route("/api/v1/account/devices", get(mobile::devices))
        .route("/api/v1/account/logins", get(palmx::linked))
        .route("/api/v1/account/sessions", get(session::list))
        .route("/api/v1/account/sessions/:id", delete(session::remove))
        .route(
            "/api/v1/account/profile",
            get(session::get_profile).patch(session::set_profile),
        )
        .route("/api/v1/auth/session", post(session::exchange))
        .route("/api/v1/auth/token", post(session::refresh))
        .route("/api/v1/auth/signout", post(session::sign_out))
        .route("/palm/capture", get(palm::capture))
        .route("/api/v1/palm", get(palm::status).delete(palm::forget))
        .route("/api/v1/palm/enroll_token", post(palm::enroll_token))
        .route("/api/v1/auth/palm", post(palm::sign_in))
        .route("/api/v1/auth/palm/register", post(palm::register_start))
        .route(
            "/api/v1/auth/palm/register/finish",
            post(palm::register_finish),
        )
        .route("/api/v1/auth/palm/handoff", post(palm::handoff_start))
        .route("/api/v1/auth/palm/handoff/:id", get(palm::handoff_poll))
        .route(
            "/api/v1/auth/palm/handoff/:id/approve",
            post(palm::handoff_approve),
        )
        .route("/api/v1/auth/palmx", post(palmx::sign_in))
        .route(
            "/api/v1/auth/palmx/bind",
            post(palmx::bind).delete(palmx::unbind),
        )
        // Phones call this when forgetting a QR binding; account endpoints
        // have nothing to revoke server-side, so accept it as a no-op.
        .route("/api/v1/bindings/current", delete(mobile::forget))
        .route(
            "/api/v1/sessions",
            get(mobile::list_sessions).post(setup::create).put(setup::create),
        )
        .route("/api/v1/backends", get(setup::backends))
        .route("/api/v1/backends/:key/models", get(setup::models))
        .route("/api/v1/auth/qr/handoff", post(qr::create))
        .route("/api/v1/auth/qr/handoff/:id", get(qr::poll))
        .route("/api/v1/auth/qr/handoff/:id/approve", post(qr::approve))
        .route("/api/v1/fs/list", get(setup::directories))
        .route("/api/v1/model-quota", get(setup::model_quota))
        .route("/api/v1/memory/pending", get(setup::memory_pending))
        .route("/api/v1/memory/pending/:id/review", post(setup::memory_review))
        .route("/api/v1/memory/search", get(setup::memory_search))
        .route("/api/v1/memory/recent", get(setup::memory_recent))
        .route(kode_relay_protocol::BOT_ROSTER_PATH, get(setup::bot_roster))
        .route(
            "/api/v1/messaging/workbench/watches",
            get(setup::bot_watches),
        )
        .route(
            "/api/v1/messaging/workbench/bot-tasks",
            get(setup::bot_tasks_list).post(setup::bot_tasks_change),
        )
        .route(
            "/api/v1/messaging/sessions/:id/cursor",
            get(setup::session_cursor_get).post(setup::session_cursor_advance),
        )
        .route("/api/v1/sessions/:id/file-preview", get(setup::file_preview))
        .route("/api/v1/sessions/:id/media", get(setup::media))
        .route("/api/v1/sessions/:id/fs-download", get(setup::media))
        .route("/api/v1/sessions/:id/fs-archive", get(setup::media))
        .route("/api/v1/sessions/:id/fs-stat", get(setup::file_preview))
        .route("/api/v1/sessions/:id/fs-list", get(setup::file_preview))
        .route("/api/v1/images/:id", get(setup::image))
        .route(
            "/api/v1/attachments",
            post(setup::attachment).layer(DefaultBodyLimit::max(
                kode_relay_protocol::MAX_ATTACHMENT_REQUEST_BYTES,
            )),
        )
        .route(
            "/api/v1/sessions/:id",
            get(mobile::get_session).delete(mobile::delete_session),
        )
        .route("/api/v1/sessions/:id/history", get(setup::history))
        .route("/api/v1/sessions/:id/input", post(mobile::post_input))
        .route(
            "/api/v1/sessions/:id/queue/:item_id",
            axum::routing::patch(mobile::patch_queue_item).delete(mobile::delete_queue_item),
        )
        .route("/api/v1/sessions/:id/queue/:item_id/steer", post(mobile::post_queue_steer))
        .route(
            "/api/v1/sessions/:id/interrupt",
            post(mobile::post_interrupt),
        )
        .route("/api/v1/sessions/:id/answer", post(mobile::post_answer))
        .route(
            "/api/v1/sessions/:id/plan_response",
            post(mobile::post_plan_response),
        )
        .route("/api/v1/sessions/:id/mode", post(mobile::post_mode))
        .route("/api/v1/sessions/:id/model", post(mobile::post_model))
        .route("/ws", get(mobile::ws_upgrade))
        .layer(TraceLayer::new_for_http().make_span_with(|request: &axum::http::Request<_>| {
            tracing::debug_span!("http.request", method = %request.method(), path = request.uri().path())
        }))
        .with_state(state)
}

const MOBILE_SESSION_CAPABILITIES: &[&str] = {
    use kode_relay_protocol::session_capability::*;
    &[
        QUEUE_EDIT,
        QUEUE_STEER,
        WORKBENCH_BOTS,
        SESSION_CURSOR,
        SESSION_DISPATCH_CREATE,
        INPUT_MODE,
    ]
};

async fn healthz(axum::extract::State(state): axum::extract::State<RelayState>) -> Json<Value> {
    // Clients show only the sign-in methods listed here, in this order, and
    // ignore ids they do not know, so new methods need no client release.
    let mut login_methods = Vec::new();
    if let Some(palm) = state.palm() {
        login_methods.push(json!({"id": "palm", "app_id": palm.app_id, "sdk_url": palm.sdk_url}));
    }
    if let Some(palmx) = state.palmx() {
        login_methods
            .push(json!({"id": "palmx", "app_id": palmx.app_id, "base_url": palmx.base_url}));
    }
    login_methods.push(json!({"id": "email"}));
    let mut capabilities = vec![kode_relay_protocol::FEATURE_PEER_LINK];
    if state.sessions().is_some() {
        capabilities.extend_from_slice(MOBILE_SESSION_CAPABILITIES);
    }
    if state.inner.state_db.is_some() {
        capabilities.push(kode_relay_protocol::FEATURE_DEVICE_SUMMARY);
        capabilities.push(kode_relay_protocol::FEATURE_PA_ACTIVITY_SYNC);
        capabilities.push(kode_relay_protocol::FEATURE_PA_SESSION_ROTATE);
        capabilities.push(kode_relay_protocol::FEATURE_PA_PARTNER_COMMS);
        capabilities.extend([kode_relay_protocol::FEATURE_PA_GIT, kode_relay_protocol::FEATURE_PA_CONFIG, kode_relay_protocol::FEATURE_PA_REFLECTIONS]);
    }
    Json(json!({
        "status": "ok",
        "server_kind": "kode-relay",
        "issuer": state.inner.issuer,
        "login_methods": login_methods,
        // Clients that see this ask sign-ins for relay sessions.
        "sessions": state.sessions().is_some(),
        "capabilities": capabilities,
        "version": env!("CARGO_PKG_VERSION"),
        "deployment_id": std::env::var("KODE_RELAY_DEPLOYMENT_ID").ok(),
    }))
}

#[derive(Debug)]
pub(crate) enum ApiError {
    BadRequest(String),
    Unauthorized,
    NotFound(String),
    Conflict(String),
    TooManyRequests,
    BadGateway(String),
    /// A sign-in proof (e.g. a palm scan) that does not prove an account.
    SignInRejected(String),
    /// A refresh token that was already spent; the session is revoked.
    RefreshReplayed,
    Unavailable,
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
            Self::NotFound(v) => (StatusCode::NOT_FOUND, "not_found", v),
            Self::Conflict(v) => (StatusCode::CONFLICT, "conflict", v),
            Self::TooManyRequests => (
                StatusCode::TOO_MANY_REQUESTS,
                "rate_limited",
                "too many sign-in attempts; retry in a minute".into(),
            ),
            Self::BadGateway(v) => (StatusCode::BAD_GATEWAY, "upstream", v),
            Self::SignInRejected(v) => (StatusCode::UNAUTHORIZED, "sign_in_rejected", v),
            Self::RefreshReplayed => (
                StatusCode::UNAUTHORIZED,
                "refresh_replayed",
                "refresh token already used; session revoked".into(),
            ),
            Self::Unavailable => (
                StatusCode::SERVICE_UNAVAILABLE,
                "identity_unavailable",
                "account service is unreachable; retry shortly".into(),
            ),
        };
        (status, Json(json!({ "error": error, "detail": detail }))).into_response()
    }
}

pub(crate) fn bearer(headers: &HeaderMap) -> Option<String> {
    headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

/// Device ids come from desktops; keep them short and URL/header safe.
pub(crate) fn valid_device_id(raw: &str) -> bool {
    !raw.is_empty()
        && raw.len() <= 128
        && raw
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_' | b'.'))
}

pub(crate) fn device_from_headers(headers: &HeaderMap) -> Result<String, ApiError> {
    headers
        .get(kode_relay_protocol::NODE_HEADER)
        .or_else(|| headers.get(DEVICE_HEADER))
        .or_else(|| headers.get("X-Kode-Device-Id"))
        .or_else(|| headers.get("X-Kode-Worker-Id"))
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| valid_device_id(value))
        .map(str::to_string)
        .ok_or_else(|| ApiError::BadRequest(format!("{DEVICE_HEADER} header is required")))
}

/// The signing-in client's own device id (`x-device-id`), forwarded to
/// CloudBase and recorded on relay sessions. Clients that predate the header
/// get a fresh id per sign-in, which never collides with another device.
pub(crate) fn client_device_id(headers: &HeaderMap) -> String {
    headers
        .get("x-device-id")
        .and_then(|value| value.to_str().ok())
        .filter(|id| {
            (8..=64).contains(&id.len())
                && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        })
        .map(str::to_string)
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string())
}

pub(crate) fn idempotency_key(headers: &HeaderMap) -> Option<String> {
    headers
        .get("Idempotency-Key")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|v| !v.is_empty() && v.len() <= 128)
        .map(str::to_string)
}

pub(crate) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
