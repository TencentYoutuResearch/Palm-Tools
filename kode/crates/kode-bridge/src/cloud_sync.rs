//! Outbound-only centralized session synchronization for the GUI.
//!
//! The server never dials this process. A one-time QR claim enables upload;
//! before that the agent connection carries only registration/heartbeats.
//! Account-relay backends skip registration and pairing: the desktop signs in
//! with its owner's account and uploads only while a phone is viewing it.

use std::{
    collections::{HashMap, HashSet, VecDeque},
    fs::File,
    io::Read,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::Duration,
};

use base64::Engine;
use futures_util::{SinkExt, StreamExt};
use kode_relay_protocol::{
    ServerFrame, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENT_CHUNK_BYTES,
};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio_tungstenite::{
    connect_async,
    tungstenite::{client::IntoClientRequest, http::HeaderValue, Message},
};
use uuid::Uuid;

use crate::account::{
    AccountClient, AccountSession, LoginMethod, LoginMethodInfo, PalmHandoff, PalmxPending, PalmxStatus,
    PendingSignIn,
};

const MAX_COMMAND_RECEIPTS: usize = 512;
// A phone fetches the roster, avatars and backgrounds in parallel on first paint.
const MAX_SETUP_TASKS: usize = 32;
const WORKER_HEADER: &str = "X-Kode-Worker-Id";
/// A connection that stayed up this long resets the reconnect backoff, so a
/// relay closing an expiring token's socket is followed by a quick reconnect.
const STABLE_CONNECTION: Duration = Duration::from_secs(60);

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CloudSyncStatus {
    pub server_url: String,
    pub device_id: Option<String>,
    pub active_backend_id: Option<String>,
    pub backends: Vec<CloudBackendSummary>,
    pub state: String,
    pub connected: bool,
    pub sync_enabled: bool,
    pub binding_count: u64,
    pub last_error: Option<String>,
    #[serde(default)]
    pub account_email: Option<String>,
    /// Display label of the active account: name, else address, else a
    /// short account id.
    #[serde(default)]
    pub account_label: Option<String>,
    #[serde(default)]
    pub account_method: Option<LoginMethod>,
    #[serde(default)]
    pub account_name: Option<String>,
    /// HTTPS avatar URL from the account profile.
    #[serde(default)]
    pub account_picture: Option<String>,
}

/// Why a PalmX QR is on screen.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PalmxPurpose {
    SignIn,
    /// Link the palm to the signed-in account.
    Bind,
}

/// What the PalmX dialog shows. `done` means the purpose was fulfilled.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PalmxProgress {
    pub state: String,
    pub qr_payload: String,
    pub expires_at: u64,
    pub done: bool,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BackendKind {
    /// A user-deployed kode-sync-server paired by QR code.
    #[default]
    SelfHosted,
    /// The multi-account kode-relay; identity comes from an account sign-in.
    AccountRelay,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CloudBackendSummary {
    pub id: String,
    pub name: String,
    pub server_url: String,
    pub ssh_host: Option<String>,
    pub ssh_port: Option<u16>,
    pub remote_port: Option<u16>,
    pub deployment_kind: Option<String>,
    pub remote_deploy_dir: Option<String>,
    pub managed: bool,
    pub active: bool,
    pub kind: BackendKind,
    pub account_email: Option<String>,
    pub account_label: Option<String>,
    pub account_method: Option<LoginMethod>,
    pub account_picture: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct CommandReceipt {
    id: String,
    status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct CloudBackendConfig {
    id: String,
    name: String,
    server_url: String,
    #[serde(default)]
    ssh_host: Option<String>,
    #[serde(default)]
    ssh_port: Option<u16>,
    #[serde(default)]
    remote_port: Option<u16>,
    #[serde(default)]
    deployment_kind: Option<String>,
    #[serde(default)]
    remote_deploy_dir: Option<String>,
    #[serde(default)]
    managed: bool,
    #[serde(default)]
    device_id: Option<String>,
    #[serde(default)]
    device_token: Option<String>,
    /// Desktop-owned binding used only to inspect and control sibling Workers.
    #[serde(default)]
    monitor_token: Option<String>,
    #[serde(default)]
    command_receipts: VecDeque<CommandReceipt>,
    #[serde(default)]
    kind: BackendKind,
    #[serde(default)]
    account: Option<AccountSession>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct CloudSyncConfig {
    installation_id: String,
    #[serde(default)]
    active_backend_id: Option<String>,
    #[serde(default)]
    backends: Vec<CloudBackendConfig>,
    // Legacy single-backend fields. They are read once and migrated into
    // `backends`, then omitted from subsequent writes.
    #[serde(default, skip_serializing)]
    server_url: Option<String>,
    #[serde(default, skip_serializing)]
    device_id: Option<String>,
    #[serde(default, skip_serializing)]
    device_token: Option<String>,
    #[serde(default)]
    #[serde(skip_serializing)]
    command_receipts: VecDeque<CommandReceipt>,
}

impl Default for CloudSyncConfig {
    fn default() -> Self {
        Self {
            installation_id: Uuid::new_v4().to_string(),
            active_backend_id: None,
            backends: Vec::new(),
            server_url: None,
            device_id: None,
            device_token: None,
            command_receipts: VecDeque::new(),
        }
    }
}

impl CloudSyncConfig {
    fn active_backend(&self) -> Option<&CloudBackendConfig> {
        let id = self.active_backend_id.as_deref()?;
        self.backends.iter().find(|backend| backend.id == id)
    }

    fn active_backend_mut(&mut self) -> Option<&mut CloudBackendConfig> {
        let id = self.active_backend_id.clone()?;
        self.backends.iter_mut().find(|backend| backend.id == id)
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct CloudPairingPayload {
    pub pairing_id: String,
    pub secret: String,
    pub uri: String,
    pub expires_at: u64,
}

#[derive(Clone)]
pub struct CloudSyncManager {
    inner: Arc<Inner>,
}

#[doc(hidden)]
pub struct Inner {
    ctx: Arc<crate::Ctx>,
    config_path: PathBuf,
    config: Mutex<CloudSyncConfig>,
    status: Mutex<CloudSyncStatus>,
    /// Ticks on every status or config change; status surfaces subscribe
    /// instead of polling.
    status_changes: tokio::sync::watch::Sender<()>,
    pa_changed: tokio::sync::Notify,
    pa_claim_primary: std::sync::atomic::AtomicBool,
    generation: AtomicU64,
    boot_id: String,
    client: reqwest::Client,
    account: AccountClient,
    headless: std::sync::atomic::AtomicBool,
    connections_enabled: std::sync::atomic::AtomicBool,
    pending_sign_in: Mutex<Option<PendingSignIn>>,
    pending_palmx: tokio::sync::Mutex<Option<(PalmxPending, PalmxPurpose)>>,
    pending_palm: tokio::sync::Mutex<Option<PalmHandoff>>,
    /// CloudBase rotates refresh tokens: a second refresh with the same
    /// token fails and signs the account out. One refresh at a time, and
    /// each re-reads the saved session first.
    refresh_lock: tokio::sync::Mutex<()>,
    /// The relay answered that it issues no sessions; stop asking until
    /// the next start.
    relay_sessions_unsupported: std::sync::atomic::AtomicBool,
    /// After a failed exchange, epoch ms before which none is retried.
    upgrade_retry_at: AtomicU64,
}

struct StatusGuard<'a> {
    status: parking_lot::MutexGuard<'a, CloudSyncStatus>,
    changes: &'a tokio::sync::watch::Sender<()>,
}

impl std::ops::Deref for StatusGuard<'_> {
    type Target = CloudSyncStatus;
    fn deref(&self) -> &CloudSyncStatus {
        &self.status
    }
}

impl std::ops::DerefMut for StatusGuard<'_> {
    fn deref_mut(&mut self) -> &mut CloudSyncStatus {
        &mut self.status
    }
}

impl Drop for StatusGuard<'_> {
    fn drop(&mut self) {
        self.changes.send_modify(|_| {});
    }
}

impl CloudSyncManager {
    pub fn new(ctx: Arc<crate::Ctx>) -> Self {
        Self::with_config_path(ctx, config_path())
    }

    /// Headless hosts and the CLI share the desktop's config file: `kode login`
    /// saves there and then asks the desktop to reload, which only reaches the
    /// saved settings when both read the same file. A copy an earlier build left
    /// in `~/.kode` is adopted while the shared file does not exist yet.
    pub fn for_headless(ctx: Arc<crate::Ctx>) -> Self {
        let manager = Self::with_config_path(ctx, headless_config_path());
        manager.inner.connections_enabled.store(false, Ordering::Relaxed);
        manager
    }

    #[cfg(test)]
    pub(crate) fn isolated_for_test(ctx: Arc<crate::Ctx>, config_path: PathBuf) -> Self {
        Self::with_config_path(ctx, config_path)
    }

    fn with_config_path(ctx: Arc<crate::Ctx>, config_path: PathBuf) -> Self {
        let mut shared = ctx.cloud_sync.lock();
        if let Some(inner) = shared.upgrade() {
            return Self { inner };
        }
        let mut config = load_config(&config_path).unwrap_or_default();
        migrate_legacy_backend(&mut config);
        let default_server = std::env::var("KODE_SYNC_SERVER_URL")
            .ok()
            .map(|value| value.trim_end_matches('/').to_string())
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| "http://127.0.0.1:8787".into());
        let active = config.active_backend().cloned();
        let status = CloudSyncStatus {
            server_url: active
                .as_ref()
                .map(|backend| backend.server_url.clone())
                .unwrap_or(default_server),
            device_id: active
                .as_ref()
                .and_then(|backend| backend.device_id.clone()),
            active_backend_id: active.as_ref().map(|backend| backend.id.clone()),
            backends: backend_summaries(&config),
            state: if active.is_some() {
                "offline".into()
            } else {
                "not_configured".into()
            },
            connected: false,
            sync_enabled: false,
            binding_count: 0,
            last_error: None,
            account_email: None,
            account_label: None,
            account_method: None,
            account_name: None,
            account_picture: None,
        };
        // The installation id already names this desktop to the relay; it is
        // also its device id on sign-ins and relay sessions.
        let account = AccountClient::for_device(config.installation_id.clone(), host_name());
        let manager = Self {
            inner: Arc::new(Inner {
                ctx: ctx.clone(),
                config_path,
                config: Mutex::new(config),
                status: Mutex::new(status),
                status_changes: tokio::sync::watch::Sender::new(()),
                pa_changed: tokio::sync::Notify::new(),
                pa_claim_primary: Default::default(),
                generation: AtomicU64::new(0),
                boot_id: Uuid::new_v4().to_string(),
                client: reqwest::Client::builder()
                    .connect_timeout(Duration::from_secs(8))
                    .timeout(Duration::from_secs(15))
                    .build()
                    .expect("cloud sync HTTP client"),
                account,
                headless: Default::default(),
                connections_enabled: true.into(),
                pending_sign_in: Mutex::new(None),
                pending_palmx: tokio::sync::Mutex::new(None),
                pending_palm: tokio::sync::Mutex::new(None),
                refresh_lock: tokio::sync::Mutex::new(()),
                relay_sessions_unsupported: std::sync::atomic::AtomicBool::new(false),
                upgrade_retry_at: AtomicU64::new(0),
            }),
        };
        *shared = Arc::downgrade(&manager.inner);
        manager
    }

    pub(crate) async fn set_headless(&self) -> Result<(), String> {
        self.inner.headless.store(true, Ordering::Relaxed);
        let _file_lock = lock_refresh(&self.inner.config_path).await?;
        if !self.inner.config_path.exists() {
            self.save_config(&self.inner.config.lock())?;
        }
        Ok(())
    }

    pub fn start_saved(&self) {
        self.inner.connections_enabled.store(true, Ordering::Relaxed);
        if self.inner.config.lock().active_backend().is_some() {
            self.restart_agent();
        }
    }

    pub fn status(&self) -> CloudSyncStatus {
        let mut status = self.inner.status.lock().clone();
        let config = self.inner.config.lock();
        status.backends = backend_summaries(&config);
        status.active_backend_id = config.active_backend_id.clone();
        apply_account(&mut status, config.active_backend().and_then(|backend| backend.account.as_ref()));
        status
    }

    /// Wakes on every status or config change. Changes come in bursts and
    /// some leave the visible status as it was, so compare `status()`
    /// before forwarding.
    pub fn subscribe_status(&self) -> tokio::sync::watch::Receiver<()> {
        self.inner.status_changes.subscribe()
    }

    /// Status for writing; subscribers are woken when the guard drops.
    fn status_mut(&self) -> StatusGuard<'_> {
        StatusGuard {
            status: self.inner.status.lock(),
            changes: &self.inner.status_changes,
        }
    }

    fn save_config(&self, config: &CloudSyncConfig) -> Result<(), String> {
        let saved = save_config(&self.inner.config_path, config);
        self.inner.status_changes.send_modify(|_| {});
        saved
    }

    pub async fn list_workers(&self) -> Result<Value, String> {
        let (server_url, token) = self.device_http_context()?;
        let response = self
            .inner
            .client
            .get(format!("{server_url}/api/v1/workers"))
            .bearer_auth(token)
            .send()
            .await
            .map_err(friendly_network_error)?;
        if !response.status().is_success() {
            return Err(response_error(response).await);
        }
        response
            .json::<Value>()
            .await
            .map_err(|error| format!("invalid Worker directory response: {error}"))
    }

    pub async fn rename_worker(
        &self,
        worker_id: &str,
        display_name: &str,
    ) -> Result<Value, String> {
        if !worker_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-_.:".contains(&byte))
        {
            return Err("invalid worker id".into());
        }
        let display_name = display_name.trim();
        if display_name.is_empty()
            || display_name.len() > 128
            || display_name.chars().any(char::is_control)
        {
            return Err("Worker name must be 1-128 visible characters".into());
        }
        let (server_url, token) = self.device_http_context()?;
        let worker = url::form_urlencoded::byte_serialize(worker_id.as_bytes()).collect::<String>();
        let response = self
            .inner
            .client
            .patch(format!("{server_url}/api/v1/workers/{worker}"))
            .bearer_auth(token)
            .json(&json!({ "display_name": display_name }))
            .send()
            .await
            .map_err(friendly_network_error)?;
        if !response.status().is_success() {
            return Err(response_error(response).await);
        }
        response
            .json::<Value>()
            .await
            .map_err(|error| format!("invalid Worker profile response: {error}"))
    }

    /// Retire an offline Worker registration from the active sync server.
    /// The server rejects online Workers so removing a directory record can
    /// never disconnect an Agent that may still be executing work.
    pub async fn remove_worker(&self, worker_id: &str) -> Result<Value, String> {
        if worker_id.is_empty()
            || !worker_id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"-_.:".contains(&byte))
        {
            return Err("invalid worker id".into());
        }
        let (server_url, token) = self.device_http_context()?;
        let worker = url::form_urlencoded::byte_serialize(worker_id.as_bytes()).collect::<String>();
        let response = self
            .inner
            .client
            .delete(format!("{server_url}/api/v1/workers/{worker}"))
            .bearer_auth(token)
            .send()
            .await
            .map_err(friendly_network_error)?;
        if response.status() == reqwest::StatusCode::METHOD_NOT_ALLOWED {
            return Err(
                "This sync server is older than this Desktop build and does not support Worker removal. Upgrade the server and retry."
                    .into(),
            );
        }
        if !response.status().is_success() {
            return Err(response_error(response).await);
        }
        response
            .json::<Value>()
            .await
            .map_err(|error| format!("invalid Worker removal response: {error}"))
    }

    /// Bindings that may still reach this desktop: the phones it paired and
    /// the monitor bindings it minted. Listed with the desktop's own device
    /// bearer, which the sync server accepts for this device alone.
    pub async fn list_bindings(&self) -> Result<Value, String> {
        let response = self
            .device_binding_request(reqwest::Method::GET, "")
            .await?
            .send()
            .await
            .map_err(friendly_network_error)?;
        let response = Self::from_server_with_bindings(response)?;
        if !response.status().is_success() {
            return Err(response_error(response).await);
        }
        response
            .json::<Value>()
            .await
            .map_err(|error| format!("invalid binding list response: {error}"))
    }

    /// Revokes one binding of this desktop. A lost phone loses access this
    /// way without pairing every other phone again.
    pub async fn revoke_binding(&self, binding_id: &str) -> Result<(), String> {
        if binding_id.is_empty()
            || binding_id.len() > 200
            || !binding_id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"-_".contains(&byte))
        {
            return Err("invalid binding id".into());
        }
        let response = self
            .device_binding_request(reqwest::Method::DELETE, binding_id)
            .await?
            .send()
            .await
            .map_err(friendly_network_error)?;
        let response = Self::from_server_with_bindings(response)?;
        if !response.status().is_success() {
            return Err(response_error(response).await);
        }
        Ok(())
    }

    /// A request to this desktop's bindings on the active sync server.
    async fn device_binding_request(
        &self,
        method: reqwest::Method,
        binding_id: &str,
    ) -> Result<reqwest::RequestBuilder, String> {
        let (server_url, device_id, device_token) = {
            let config = self.inner.config.lock();
            let backend = config
                .active_backend()
                .ok_or_else(|| "cloud sync server is not configured".to_string())?;
            let device_id = backend
                .device_id
                .clone()
                .ok_or_else(|| "Worker is not registered with the sync server".to_string())?;
            (backend.server_url.clone(), device_id, backend.device_token.clone())
        };
        let device_token =
            device_token.ok_or_else(|| "Worker is not registered with the sync server".to_string())?;
        let device = url::form_urlencoded::byte_serialize(device_id.as_bytes()).collect::<String>();
        let path = if binding_id.is_empty() {
            format!("{server_url}/api/v1/devices/{device}/bindings")
        } else {
            format!("{server_url}/api/v1/devices/{device}/bindings/{binding_id}")
        };
        Ok(self.inner.client.request(method, path).bearer_auth(device_token))
    }

    /// A server from before bindings could be managed answers that no such
    /// route exists. Say that plainly instead of showing a routing failure.
    /// This server writes a JSON error for every request it refuses, so a
    /// "not found" without one came from the router of an older server; with
    /// one, the binding itself was missing and the server's message stands.
    fn from_server_with_bindings(response: reqwest::Response) -> Result<reqwest::Response, String> {
        let status = response.status();
        let json_error = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| value.starts_with("application/json"));
        if matches!(
            status,
            reqwest::StatusCode::NOT_FOUND | reqwest::StatusCode::METHOD_NOT_ALLOWED
        ) && !json_error
        {
            return Err(format!(
                "This sync server is older than this Desktop build and does not support managing paired devices ({status}). Upgrade the server and retry."
            ));
        }
        Ok(response)
    }

    pub async fn worker_inventory(&self, worker_id: &str) -> Result<Value, String> {
        if !worker_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-_.:".contains(&byte))
        {
            return Err("invalid worker id".into());
        }
        let (server_url, token) = self.device_http_context()?;
        let worker = url::form_urlencoded::byte_serialize(worker_id.as_bytes()).collect::<String>();
        let response = self
            .inner
            .client
            .get(format!("{server_url}/api/v1/workers/{worker}/inventory"))
            .bearer_auth(token)
            .send()
            .await
            .map_err(friendly_network_error)?;
        if !response.status().is_success() {
            return Err(response_error(response).await);
        }
        response
            .json::<Value>()
            .await
            .map_err(|error| format!("invalid Worker inventory response: {error}"))
    }

    pub async fn worker_sessions(&self, worker_id: &str) -> Result<Value, String> {
        if !worker_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-_.:".contains(&byte))
        {
            return Err("invalid worker id".into());
        }
        let (server_url, token, worker_id) = self.monitor_http_context(worker_id).await?;
        let worker = url::form_urlencoded::byte_serialize(worker_id.as_bytes()).collect::<String>();
        let response = self
            .inner
            .client
            .get(format!("{server_url}/api/v1/workers/{worker}/sessions"))
            .bearer_auth(token)
            .header(WORKER_HEADER, &worker_id)
            .send()
            .await
            .map_err(friendly_network_error)?;
        if !response.status().is_success() {
            return Err(response_error(response).await);
        }
        response
            .json::<Value>()
            .await
            .map_err(|error| format!("invalid Worker session response: {error}"))
    }

    pub async fn worker_session_history(
        &self,
        worker_id: &str,
        session_id: i64,
        from: u64,
        limit: usize,
        before: Option<u64>,
    ) -> Result<Value, String> {
        let (server_url, token, worker_id) = self.monitor_http_context(worker_id).await?;
        let mut request = self
            .inner
            .client
            .get(format!("{server_url}/api/v1/sessions/{session_id}/history"))
            .query(&[("from", from), ("limit", limit.clamp(1, 2000) as u64)])
            .bearer_auth(token)
            .header(WORKER_HEADER, &worker_id);
        if let Some(before) = before {
            request = request.query(&[("before", before)]);
        }
        let response = request
            .send()
            .await
            .map_err(friendly_network_error)?;
        if !response.status().is_success() {
            return Err(response_error(response).await);
        }
        response
            .json::<Value>()
            .await
            .map_err(|error| format!("invalid Worker session history: {error}"))
    }

    pub async fn worker_session_command(
        &self,
        worker_id: &str,
        session_id: i64,
        op: &str,
        body: Value,
    ) -> Result<Value, String> {
        if !matches!(
            op,
            "input" | "interrupt" | "answer" | "plan_response" | "delete" | "rename" | "model" | "mode"
        ) {
            return Err(format!("unsupported Worker command: {op}"));
        }
        let (server_url, token, worker_id) = self.monitor_http_context(worker_id).await?;
        let url = match op {
            "delete" | "rename" => format!("{server_url}/api/v1/sessions/{session_id}"),
            _ => format!("{server_url}/api/v1/sessions/{session_id}/{op}"),
        };
        let request = match op {
            "delete" => self.inner.client.delete(url),
            "rename" => self.inner.client.patch(url),
            _ => self.inner.client.post(url),
        };
        let response = request
            .bearer_auth(token)
            .header(WORKER_HEADER, &worker_id)
            .header("Idempotency-Key", Uuid::new_v4().to_string())
            .json(&body)
            .send()
            .await
            .map_err(friendly_network_error)?;
        if !response.status().is_success() {
            return Err(response_error(response).await);
        }
        response
            .json::<Value>()
            .await
            .map_err(|error| format!("invalid Worker command response: {error}"))
    }

    pub async fn worker_backends(&self, worker_id: &str) -> Result<Value, String> {
        let (server_url, token, worker_id) = self.monitor_http_context(worker_id).await?;
        let response = self
            .inner
            .client
            .get(format!("{server_url}/api/v1/backends"))
            .bearer_auth(token)
            .header(WORKER_HEADER, &worker_id)
            .send()
            .await
            .map_err(friendly_network_error)?;
        if !response.status().is_success() {
            return Err(response_error(response).await);
        }
        response
            .json::<Value>()
            .await
            .map_err(|error| format!("invalid Worker backend response: {error}"))
    }

    pub async fn worker_models(
        &self,
        worker_id: &str,
        backend_key: &str,
    ) -> Result<Value, String> {
        if backend_key.is_empty()
            || backend_key.len() > 200
            || !backend_key
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"-_.:".contains(&byte))
        {
            return Err("invalid backend key".into());
        }
        let (server_url, token, worker_id) = self.monitor_http_context(worker_id).await?;
        let backend =
            url::form_urlencoded::byte_serialize(backend_key.as_bytes()).collect::<String>();
        let response = self
            .inner
            .client
            .get(format!("{server_url}/api/v1/backends/{backend}/models"))
            .bearer_auth(token)
            .header(WORKER_HEADER, &worker_id)
            .send()
            .await
            .map_err(friendly_network_error)?;
        if !response.status().is_success() {
            return Err(response_error(response).await);
        }
        response
            .json::<Value>()
            .await
            .map_err(|error| format!("invalid Worker model catalogue: {error}"))
    }

    pub async fn worker_directories(
        &self,
        worker_id: &str,
        path: Option<&str>,
        show_hidden: bool,
    ) -> Result<Value, String> {
        let (server_url, token, worker_id) = self.monitor_http_context(worker_id).await?;
        let mut request = self
            .inner
            .client
            .get(format!("{server_url}/api/v1/fs/list"))
            .bearer_auth(token)
            .header(WORKER_HEADER, &worker_id)
            .query(&[("show_hidden", if show_hidden { "true" } else { "false" })]);
        if let Some(path) = path.filter(|path| !path.trim().is_empty()) {
            request = request.query(&[("path", path)]);
        }
        let response = request.send().await.map_err(friendly_network_error)?;
        if !response.status().is_success() {
            return Err(response_error(response).await);
        }
        response
            .json::<Value>()
            .await
            .map_err(|error| format!("invalid Worker directory response: {error}"))
    }

    pub async fn worker_attachments(
        &self,
        worker_id: &str,
        paths: &[String],
    ) -> Result<Vec<String>, String> {
        if paths.is_empty() || paths.len() > 6 {
            return Err("attach between 1 and 6 files".into());
        }
        let mut sources = Vec::with_capacity(paths.len());
        for raw in paths {
            let path = PathBuf::from(raw);
            if !path.is_absolute() {
                return Err("attachment paths must be absolute".into());
            }
            let metadata = std::fs::symlink_metadata(&path)
                .map_err(|error| format!("{}: {error}", path.display()))?;
            if metadata.file_type().is_symlink() || !metadata.is_file() {
                return Err(format!("unsupported attachment: {}", path.display()));
            }
            if metadata.len() == 0 || metadata.len() > MAX_ATTACHMENT_BYTES {
                return Err(format!(
                    "attachments must be between 1 byte and {} MB",
                    MAX_ATTACHMENT_BYTES / 1024 / 1024
                ));
            }
            let name = path
                .file_name()
                .and_then(|value| value.to_str())
                .filter(|value| !value.is_empty() && !value.chars().any(char::is_control))
                .ok_or_else(|| format!("invalid attachment name: {}", path.display()))?
                .to_string();
            sources.push((path, name, metadata.len()));
        }

        let (server_url, token, worker_id) = self.monitor_http_context(worker_id).await?;
        let mut uploaded = Vec::with_capacity(sources.len());
        for (path, name, size) in sources {
            let mut file = File::open(&path).map_err(|error| error.to_string())?;
            let upload_id = Uuid::new_v4().simple().to_string();
            let mut offset = 0_u64;
            while offset < size {
                let remaining = usize::try_from(size - offset).unwrap_or(usize::MAX);
                let mut bytes = vec![0_u8; remaining.min(MAX_ATTACHMENT_CHUNK_BYTES)];
                let read = file.read(&mut bytes).map_err(|error| error.to_string())?;
                if read == 0 {
                    return Err(format!("{} changed while uploading", path.display()));
                }
                bytes.truncate(read);
                let response = self
                    .inner
                    .client
                    .post(format!("{server_url}/api/v1/attachments"))
                    .bearer_auth(&token)
                    .header(WORKER_HEADER, &worker_id)
                    .timeout(Duration::from_secs(60))
                    .json(&json!({
                        "upload_id": upload_id,
                        "name": name,
                        "size": size,
                        "offset": offset,
                        "data": base64::engine::general_purpose::STANDARD.encode(&bytes),
                    }))
                    .send()
                    .await
                    .map_err(friendly_network_error)?;
                if !response.status().is_success() {
                    return Err(response_error(response).await);
                }
                let body = response
                    .json::<Value>()
                    .await
                    .map_err(|error| format!("invalid attachment response: {error}"))?;
                offset += read as u64;
                if offset == size {
                    let remote = body["path"]
                        .as_str()
                        .filter(|value| !value.is_empty())
                        .ok_or("Worker attachment response omitted path")?;
                    uploaded.push(remote.to_string());
                }
            }
        }
        Ok(uploaded)
    }

    pub async fn worker_create_session(
        &self,
        worker_id: &str,
        body: Value,
    ) -> Result<Value, String> {
        let (server_url, token, worker_id) = self.monitor_http_context(worker_id).await?;
        let idempotency_key = body["idempotency_key"].as_str()
            .filter(|key| crate::messaging::model::valid_id(key))
            .map(str::to_owned)
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let method = if idempotency_key.starts_with(kode_relay_protocol::DISPATCH_CREATE_KEY_PREFIX) {
            reqwest::Method::PUT
        } else {
            reqwest::Method::POST
        };
        let response = self
            .inner
            .client
            .request(method, format!("{server_url}/api/v1/sessions"))
            .bearer_auth(token)
            .header(WORKER_HEADER, &worker_id)
            .header("Idempotency-Key", idempotency_key)
            .json(&body)
            .send()
            .await
            .map_err(friendly_network_error)?;
        if !response.status().is_success() {
            return Err(response_error(response).await);
        }
        response
            .json::<Value>()
            .await
            .map_err(|error| format!("invalid Worker session create response: {error}"))
    }

    pub(crate) async fn monitor_http_context(
        &self,
        worker_id: &str,
    ) -> Result<(String, String, String), String> {
        if worker_id.is_empty()
            || !worker_id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"-_.:".contains(&byte))
        {
            return Err("invalid worker id".into());
        }
        let backend = self
            .inner
            .config
            .lock()
            .active_backend()
            .cloned()
            .ok_or_else(|| "cloud sync server is not configured".to_string())?;
        if let Some(token) = backend.monitor_token.clone() {
            return Ok((backend.server_url, token, worker_id.to_string()));
        }
        let device_id = backend
            .device_id
            .clone()
            .ok_or_else(|| "Worker is not registered with the sync server".to_string())?;
        let device_token = backend
            .device_token
            .clone()
            .ok_or_else(|| "Worker is not registered with the sync server".to_string())?;
        let device = url::form_urlencoded::byte_serialize(device_id.as_bytes()).collect::<String>();
        // A device bearer can only mint a monitor binding for itself. The
        // resulting binding token has workers.monitor and may then target any
        // registered Worker through X-Kode-Worker-Id.
        let response = self
            .inner
            .client
            .post(format!(
                "{}/api/v1/devices/{device}/monitor-binding",
                backend.server_url
            ))
            .bearer_auth(device_token)
            .send()
            .await
            .map_err(friendly_network_error)?;
        if !response.status().is_success() {
            return Err(response_error(response).await);
        }
        let value = response
            .json::<Value>()
            .await
            .map_err(|error| format!("invalid monitor binding response: {error}"))?;
        let token = value["access_token"]
            .as_str()
            .ok_or_else(|| "monitor binding response omitted access_token".to_string())?
            .to_string();
        {
            let mut config = self.inner.config.lock();
            let current = config
                .backends
                .iter_mut()
                .find(|candidate| candidate.id == backend.id)
                .ok_or_else(|| "cloud sync backend changed during monitor binding".to_string())?;
            current.monitor_token = Some(token.clone());
            self.save_config(&config)?;
        }
        Ok((backend.server_url, token, worker_id.to_string()))
    }

    fn device_http_context(&self) -> Result<(String, String), String> {
        let config = self.inner.config.lock();
        let backend = config
            .active_backend()
            .ok_or_else(|| "cloud sync server is not configured".to_string())?;
        let token = backend
            .device_token
            .clone()
            .ok_or_else(|| "Worker is not registered with the sync server".to_string())?;
        Ok((backend.server_url.clone(), token))
    }

    /// Emails a sign-in code for the account relay at `server_url`.
    pub async fn account_send_code(&self, server_url: String, email: String) -> Result<u64, String> {
        let server_url = normalize_server_url(&server_url)?;
        let (pending, expires_in) = self.inner.account.send_code(&server_url, &email).await?;
        *self.inner.pending_sign_in.lock() = Some(pending);
        Ok(expires_in)
    }

    /// Completes sign-in with the emailed code and activates the relay.
    pub async fn account_sign_in(&self, code: String) -> Result<CloudSyncStatus, String> {
        let pending = self
            .inner
            .pending_sign_in
            .lock()
            .clone()
            .ok_or_else(|| "request a sign-in code first".to_string())?;
        let session = self.inner.account.sign_in(&pending, &code, now_ms()).await?;
        self.inner.pending_sign_in.lock().take();
        self.store_account_session(&pending.server_url, session)
    }

    /// Saves a signed-in session as the relay's account backend, makes it
    /// active and reconnects. Shared by every sign-in method.
    fn store_account_session(&self, server_url: &str, session: AccountSession) -> Result<CloudSyncStatus, String> {
        {
            let mut config = self.inner.config.lock();
            let existing = config
                .backends
                .iter()
                .find(|backend| backend.kind == BackendKind::AccountRelay && backend.server_url == server_url)
                .map(|backend| backend.id.clone());
            let id = existing.unwrap_or_else(|| Uuid::new_v4().to_string());
            let name = format!("Kode account · {}", session.label());
            if let Some(backend) = config.backends.iter_mut().find(|backend| backend.id == id) {
                // A different account on the same relay is a new identity; old
                // receipts belong to the previous one.
                if backend.account.as_ref().map(|a| &a.user_id) != Some(&session.user_id) {
                    backend.command_receipts.clear();
                }
                backend.name = name;
                backend.account = Some(session);
            } else {
                config.backends.push(CloudBackendConfig {
                    id: id.clone(),
                    name,
                    server_url: server_url.to_string(),
                    ssh_host: None,
                    ssh_port: None,
                    remote_port: None,
                    deployment_kind: None,
                    remote_deploy_dir: None,
                    managed: false,
                    device_id: None,
                    device_token: None,
                    monitor_token: None,
                    command_receipts: VecDeque::new(),
                    kind: BackendKind::AccountRelay,
                    account: Some(session),
                });
            }
            config.active_backend_id = Some(id);
            self.save_config(&config)?;
        }
        self.reset_status_for_active_backend();
        self.restart_agent();
        Ok(self.status())
    }

    /// The saved account relay, whether or not it is the active backend.
    fn account_backend(&self) -> Option<CloudBackendConfig> {
        self.inner
            .config
            .lock()
            .backends
            .iter()
            .find(|backend| backend.kind == BackendKind::AccountRelay && backend.account.is_some())
            .cloned()
    }

    /// A fresh access token for the saved account, refreshing if needed.
    async fn account_token(&self) -> Result<(String, String), String> {
        let backend = self.account_backend().ok_or("sign in to a Kode account first")?;
        let session = self.fresh_session(&backend.id).await?;
        Ok((backend.server_url, session.access_token))
    }

    pub(crate) fn pa_storage_path(ctx: &crate::Ctx) -> PathBuf {
        ctx.cloud_sync.lock().upgrade()
            .map(|inner| inner.config_path.clone())
            .unwrap_or_else(config_path)
            .with_file_name("pa-local.sqlite3")
    }

    /// Fetch the active account's PA view without retaining another account's
    /// data after the selected relay changes.
    pub(crate) async fn pa_view<T: serde::de::DeserializeOwned>(
        ctx: &crate::Ctx,
        path: &str,
    ) -> Option<(String, T)> {
        let (device, response) = Self::pa_request(ctx, reqwest::Method::GET, path, None, None).await?;
        Some((device, response.ok()?))
    }

    pub(crate) fn pa_profile_account(ctx: &crate::Ctx) -> Option<[String; 3]> {
        let inner = ctx.cloud_sync.lock().upgrade()?;
        let config = inner.config.lock();
        let backend = config.active_backend()?;
        if backend.kind != BackendKind::AccountRelay {
            return None;
        }
        let account = backend.account.as_ref()?;
        Some([backend.server_url.clone(), account.issuer.clone(), account.user_id.clone()])
    }

    pub(crate) async fn pa_profile_put(
        ctx: &crate::Ctx,
        body: &impl serde::Serialize,
        account: &[String; 3],
    ) -> Option<(String, Result<kode_relay_protocol::PaCognitiveProfile, reqwest::StatusCode>)> {
        Self::pa_request(ctx, reqwest::Method::PUT, "profile", Some(serde_json::to_value(body).ok()?), Some(account)).await
    }

    pub(crate) async fn sync_pa_proposal(
        ctx: &crate::Ctx,
        account: &[String; 3],
        proposal: &kode_relay_protocol::PaGlobalProposal,
    ) -> bool {
        let result = Self::pa_request::<Value>(
            ctx, reqwest::Method::PUT, "proposals/sync", serde_json::to_value(proposal).ok(), Some(account),
        ).await;
        if !matches!(result, Some((_, Ok(_)))) {
            tracing::warn!(proposal = %proposal.id, "Could not sync approved PA proposal");
            return false;
        }
        true
    }

    pub(crate) async fn review_pa_proposal(
        ctx: &crate::Ctx, id: &str, body: Value,
    ) -> Option<Result<Value, reqwest::StatusCode>> {
        let account = Self::pa_profile_account(ctx)?;
        Self::pa_request(ctx, reqwest::Method::POST, &format!("proposals/{id}/review"),
            Some(body), Some(&account)).await.map(|(_, response)| response)
    }

    pub(crate) async fn revert_pa_revision(
        ctx: &crate::Ctx, id: &str,
    ) -> Option<Result<Value, reqwest::StatusCode>> {
        let account = Self::pa_profile_account(ctx)?;
        Self::pa_request(ctx, reqwest::Method::POST, &format!("revisions/{id}/revert"),
            None, Some(&account)).await.map(|(_, response)| response)
    }

    pub(crate) async fn pa_request<T: serde::de::DeserializeOwned>(
        ctx: &crate::Ctx,
        method: reqwest::Method,
        path: &str,
        body: Option<Value>,
        expected_account: Option<&[String; 3]>,
    ) -> Option<(String, Result<T, reqwest::StatusCode>)> {
        let inner = ctx.cloud_sync.lock().upgrade()?;
        let manager = Self { inner };
        let (backend_id, server_url, device_id, user_id, issuer) = {
            let config = manager.inner.config.lock();
            let backend = config.active_backend()?;
            if backend.kind != BackendKind::AccountRelay {
                return None;
            }
            let account = backend.account.as_ref()?;
            (
                backend.id.clone(), backend.server_url.clone(), config.installation_id.clone(),
                account.user_id.clone(), account.issuer.clone(),
            )
        };
        if expected_account.is_some_and(|account| {
            account[0] != server_url || account[1] != issuer || account[2] != user_id
        }) {
            return None;
        }
        let generation = manager.inner.generation.load(Ordering::SeqCst);
        let session = manager.fresh_session(&backend_id).await.ok()?;
        if session.user_id != user_id || session.issuer != issuer {
            return None;
        }
        let path = format!("{server_url}/api/v1/pa/{path}");
        let request = manager.inner.client.request(method, path);
        let request = match body {
            Some(body) => request.json(&body),
            None => request,
        };
        let response = request.bearer_auth(session.access_token)
            .timeout(Duration::from_secs(2)).send().await.ok()?;
        let response = if response.status().is_success() {
            Ok(response.json::<T>().await.ok()?)
        } else {
            Err(response.status())
        };
        let config = manager.inner.config.lock();
        let still_active = config.active_backend().is_some_and(|backend| {
            backend.id == backend_id && backend.server_url == server_url
                && backend.account.as_ref().is_some_and(|account| {
                    account.user_id == user_id && account.issuer == issuer
                })
        }) && manager.inner.generation.load(Ordering::SeqCst) == generation;
        still_active.then_some((device_id, response))
    }

    pub(crate) fn pa_device_id(ctx: &crate::Ctx) -> Option<String> {
        let manager = ctx.cloud_sync.lock().upgrade()?;
        let id = manager.config.lock().installation_id.clone();
        Some(id)
    }

    pub(crate) fn claim_pa_primary(ctx: &crate::Ctx) {
        if let Some(inner) = ctx.cloud_sync.lock().upgrade() {
            inner.pa_claim_primary.store(true, Ordering::SeqCst);
            inner.pa_changed.notify_one();
        }
    }

    pub(crate) fn notify_pa_changed(ctx: &crate::Ctx) {
        let hub = ctx.node_hub.lock().upgrade();
        if let Some(hub) = hub {
            crate::messaging::ext::publish_pa_event(&hub, "pa.updated", json!({}));
        }
        if let Some(inner) = ctx.cloud_sync.lock().upgrade() {
            inner.pa_changed.notify_one();
        }
    }

    pub(crate) fn matches_installation(ctx: &crate::Ctx, node: &str) -> bool {
        let manager = ctx.cloud_sync.lock().upgrade();
        manager.is_some_and(|inner| inner.config.lock().installation_id == node)
    }

    pub(crate) fn installation_id(&self) -> String {
        self.inner.config.lock().installation_id.clone()
    }

    /// Relay URL, fresh access token and this desktop's own device id, for
    /// viewing the account's other devices.
    pub(crate) async fn account_viewer(&self) -> Result<(String, String, String), String> {
        let (server_url, token) = self.account_token().await?;
        Ok((server_url, token, self.inner.config.lock().installation_id.clone()))
    }

    /// The saved session of `backend_id`, refreshed when close to expiry. A
    /// provider session from before relay sessions is exchanged for one,
    /// so it stops sharing CloudBase's single session with other devices.
    async fn fresh_session(&self, backend_id: &str) -> Result<AccountSession, String> {
        let saved = || {
            self.inner
                .config
                .lock()
                .backends
                .iter()
                .find(|b| b.id == backend_id)
                .and_then(|b| b.account.clone().map(|account| (b.server_url.clone(), account)))
                .ok_or_else(|| "sign in to a Kode account first".to_string())
        };
        let wants_upgrade = |session: &AccountSession| {
            session.relay.is_none()
                && !self.inner.relay_sessions_unsupported.load(Ordering::Relaxed)
                && self.inner.upgrade_retry_at.load(Ordering::Relaxed) <= now_ms()
        };
        let (_, session) = saved()?;
        if !session.needs_refresh(now_ms()) && !wants_upgrade(&session) {
            return Ok(session);
        }
        let _guard = self.inner.refresh_lock.lock().await;
        // The GUI and its workbench service are separate processes reading the
        // same config. Refresh tokens are single-use: two processes refreshing
        // together (e.g. both reconnecting after a network change) present the
        // same token and the provider revokes it. Serialize across processes
        // and adopt a session another process already saved.
        let _file_lock = lock_refresh(&self.inner.config_path).await?;
        self.adopt_saved_session(backend_id);
        let (server_url, mut session) = saved()?;
        let mut changed = false;
        if session.needs_refresh(now_ms()) {
            session = self.inner.account.refresh(&session, now_ms()).await?;
            changed = true;
        }
        if wants_upgrade(&session) {
            match self.inner.account.upgrade(&server_url, &session, now_ms()).await {
                Ok(Some(upgraded)) => {
                    session = upgraded;
                    changed = true;
                }
                Ok(None) => self.inner.relay_sessions_unsupported.store(true, Ordering::Relaxed),
                // The provider session still works; try again later.
                Err(error) => {
                    self.inner.upgrade_retry_at.store(now_ms() + 5 * 60 * 1000, Ordering::Relaxed);
                    tracing::warn!(%error, "could not exchange for a relay session");
                }
            }
        }
        if !changed {
            return Ok(session);
        }
        let mut config = self.inner.config.lock();
        if let Some(current) = config.backends.iter_mut().find(|b| b.id == backend_id) {
            current.account = Some(session.clone());
        }
        self.save_config(&config)?;
        Ok(session)
    }

    /// Take the on-disk session for `backend_id` when another process has
    /// refreshed it since this one loaded the config.
    fn adopt_saved_session(&self, backend_id: &str) {
        let Some(disk) = load_config(&self.inner.config_path).and_then(|config| {
            config.backends.into_iter().find(|b| b.id == backend_id).and_then(|b| b.account)
        }) else {
            return;
        };
        let mut config = self.inner.config.lock();
        if let Some(current) = config.backends.iter_mut().find(|b| b.id == backend_id) {
            if let Some(mine) = current.account.as_ref() {
                // A relay session saved by the other process replaces a
                // provider one even when it expires sooner.
                let upgraded = disk.relay.is_some() && mine.relay.is_none();
                if mine.user_id == disk.user_id && (upgraded || disk.expires_at > mine.expires_at) {
                    current.account = Some(disk);
                }
            }
        }
    }

    pub fn relay_url(&self, explicit: Option<String>) -> Result<String, String> {
        let saved = self.inner.config.lock().backends.iter()
            .find(|backend| backend.kind == BackendKind::AccountRelay)
            .map(|backend| backend.server_url.clone());
        let url = explicit.or_else(|| std::env::var("KODE_RELAY_URL").ok()).or(saved)
            .ok_or("set KODE_RELAY_URL or pass --relay")?;
        normalize_server_url(&url)
    }

    pub fn activate_relay(&self, relay: &str) -> Result<CloudSyncStatus, String> {
        let id = self.inner.config.lock().backends.iter()
            .find(|backend| backend.server_url == relay && backend.kind == BackendKind::AccountRelay && backend.account.is_some())
            .map(|backend| backend.id.clone()).ok_or("account backend was not found")?;
        self.activate_backend(&id)
    }

    pub fn signed_in(&self, relay: &str) -> bool {
        self.inner.config.lock().backends.iter().any(|backend|
            backend.server_url == relay && backend.kind == BackendKind::AccountRelay && backend.account.is_some())
    }

    pub async fn qr_login_start(&self, relay: &str, palm: bool) -> Result<crate::account::PalmHandoff, String> {
        if palm {
            self.inner.account.palm_handoff_start(relay, now_ms()).await
        } else {
            self.inner.account.qr_handoff_start(relay).await
        }
    }

    pub async fn qr_login_poll(&self, handoff: &crate::account::PalmHandoff, palm: bool)
        -> Result<Option<CloudSyncStatus>, String>
    {
        let session = if palm {
            self.inner.account.palm_handoff_poll(handoff, now_ms()).await?
        } else {
            self.inner.account.qr_handoff_poll(handoff, now_ms()).await?
        };
        let Some(session) = session else { return Ok(None); };
        let _guard = self.inner.refresh_lock.lock().await;
        let _file_lock = lock_refresh(&self.inner.config_path).await?;
        if let Some(mut disk) = load_config(&self.inner.config_path) {
            migrate_legacy_backend(&mut disk);
            *self.inner.config.lock() = disk;
        }
        self.store_account_session(&handoff.server_url, session).map(Some)
    }

    pub async fn logout_relay(&self, relay: Option<String>) -> Result<CloudSyncStatus, String> {
        let url = self.relay_url(relay)?;
        let backend = self.inner.config.lock().backends.iter()
            .find(|backend| backend.server_url == url && backend.kind == BackendKind::AccountRelay)
            .cloned().ok_or("account backend was not found")?;
        if let Ok(account) = self.fresh_session(&backend.id).await {
            self.inner.account.sign_out(&account).await;
        }
        let _guard = self.inner.refresh_lock.lock().await;
        let _file_lock = lock_refresh(&self.inner.config_path).await?;
        if let Some(mut disk) = load_config(&self.inner.config_path) {
            migrate_legacy_backend(&mut disk);
            *self.inner.config.lock() = disk;
        }
        self.remove_account_backend(&backend.id)
    }

    pub fn reload_saved(&self) -> Result<(), String> {
        let mut config = load_config(&self.inner.config_path).ok_or("could not read cloud sync config")?;
        migrate_legacy_backend(&mut config);
        *self.inner.config.lock() = config;
        self.reset_status_for_active_backend();
        self.restart_agent();
        Ok(())
    }

    pub async fn account_login_methods(&self, server_url: String) -> Result<Vec<LoginMethodInfo>, String> {
        let server_url = normalize_server_url(&server_url)?;
        self.inner.account.login_methods(&server_url).await
    }

    /// Shows a PalmX QR for signing in, or for linking a palm to the saved
    /// account (`server_url` is then the account's relay).
    pub async fn palmx_start(&self, server_url: Option<String>, purpose: PalmxPurpose) -> Result<PalmxProgress, String> {
        let server_url = match (purpose, server_url) {
            (PalmxPurpose::Bind, _) => self.account_token().await?.0,
            (PalmxPurpose::SignIn, Some(url)) => normalize_server_url(&url)?,
            (PalmxPurpose::SignIn, None) => return Err("enter the account relay URL".into()),
        };
        let pending = self.inner.account.palmx_start(&server_url).await?;
        let progress = PalmxProgress {
            state: "pending".into(),
            qr_payload: pending.qr_payload.clone(),
            expires_at: pending.expires_at,
            done: false,
        };
        *self.inner.pending_palmx.lock().await = Some((pending, purpose));
        Ok(progress)
    }

    /// Advances the PalmX flow one step; the dialog calls this every ~2 s.
    /// The lock serialises polls so a confirmed code is redeemed once.
    pub async fn palmx_poll(&self) -> Result<PalmxProgress, String> {
        let mut slot = self.inner.pending_palmx.lock().await;
        let (pending, purpose) = slot.clone().ok_or("start PalmX sign-in first")?;
        let progress = |state: &str, done: bool| PalmxProgress {
            state: state.into(),
            qr_payload: pending.qr_payload.clone(),
            expires_at: pending.expires_at,
            done,
        };
        let code = match self.inner.account.palmx_poll(&pending).await? {
            PalmxStatus::Pending => return Ok(progress("pending", false)),
            PalmxStatus::Scanned => return Ok(progress("scanned", false)),
            PalmxStatus::Denied => {
                *slot = None;
                return Ok(progress("denied", false));
            }
            PalmxStatus::Expired => {
                *slot = None;
                return Ok(progress("expired", false));
            }
            PalmxStatus::Confirmed { code } => code,
        };
        // The code is single-use whatever happens next.
        *slot = None;
        match purpose {
            PalmxPurpose::SignIn => {
                let session = self.inner.account.palmx_sign_in(&pending, &code, now_ms()).await?;
                self.store_account_session(&pending.server_url, session)?;
            }
            PalmxPurpose::Bind => {
                let (_, token) = self.account_token().await?;
                self.inner.account.palmx_bind(&pending, &code, &token).await?;
            }
        }
        Ok(progress("confirmed", true))
    }

    pub async fn palmx_cancel(&self) {
        self.inner.pending_palmx.lock().await.take();
    }

    /// Signs in with a palm capture run on this Mac.
    pub async fn palm_sign_in(&self, server_url: String, session_id: String) -> Result<CloudSyncStatus, String> {
        let server_url = normalize_server_url(&server_url)?;
        let session = self.inner.account.palm_sign_in(&server_url, &session_id, now_ms()).await?;
        self.store_account_session(&server_url, session)
    }

    /// Shows a `kode://palm-login` QR that a phone approves with a palm scan.
    pub async fn palm_handoff_start(&self, server_url: String) -> Result<PalmxProgress, String> {
        let server_url = normalize_server_url(&server_url)?;
        let handoff = self.inner.account.palm_handoff_start(&server_url, now_ms()).await?;
        let progress = PalmxProgress {
            state: "pending".into(),
            qr_payload: handoff.qr_payload.clone(),
            expires_at: handoff.expires_at,
            done: false,
        };
        *self.inner.pending_palm.lock().await = Some(handoff);
        Ok(progress)
    }

    /// The dialog calls this every ~2 s; the relay releases tokens once.
    pub async fn palm_handoff_poll(&self) -> Result<PalmxProgress, String> {
        let mut slot = self.inner.pending_palm.lock().await;
        let handoff = slot.clone().ok_or("start palm sign-in first")?;
        let progress = |state: &str, done: bool| PalmxProgress {
            state: state.into(),
            qr_payload: handoff.qr_payload.clone(),
            expires_at: handoff.expires_at,
            done,
        };
        if now_ms() / 1000 > handoff.expires_at {
            *slot = None;
            return Ok(progress("expired", false));
        }
        match self.inner.account.palm_handoff_poll(&handoff, now_ms()).await? {
            None => Ok(progress("pending", false)),
            Some(session) => {
                *slot = None;
                self.store_account_session(&handoff.server_url, session)?;
                Ok(progress("confirmed", true))
            }
        }
    }

    pub async fn palm_handoff_cancel(&self) {
        self.inner.pending_palm.lock().await.take();
    }

    /// Sign-in methods linked to the saved account (e.g. `["palmx"]`), plus
    /// `palm` when a palm is enrolled for Kode's own palm sign-in.
    pub async fn account_linked_methods(&self) -> Result<Vec<String>, String> {
        let (server_url, token) = self.account_token().await?;
        let mut linked = self.inner.account.linked_methods(&server_url, &token).await?;
        // Relays without palm answer 404; that just means "not enrolled".
        if self.inner.account.palm_enrolled(&server_url, &token).await.unwrap_or(false) {
            linked.push("palm".into());
        }
        Ok(linked)
    }

    /// Re-reads the account profile so names set on a phone show here.
    pub async fn account_profile(&self) -> Result<CloudSyncStatus, String> {
        self.account_token().await?;
        let backend = self.account_backend().ok_or("sign in to a Kode account first")?;
        let session = backend.account.clone().ok_or("sign in to a Kode account first")?;
        let session = self.inner.account.with_profile(session).await;
        self.save_account(&backend.id, session)
    }

    pub async fn account_set_name(&self, name: String) -> Result<CloudSyncStatus, String> {
        self.account_token().await?;
        let backend = self.account_backend().ok_or("sign in to a Kode account first")?;
        let session = backend.account.clone().ok_or("sign in to a Kode account first")?;
        let session = self.inner.account.set_name(&session, &name).await?;
        self.save_account(&backend.id, session)
    }

    /// Saves profile fields only: tokens may have rotated since `session`
    /// was read, and writing an old refresh token back would sign out.
    fn save_account(&self, backend_id: &str, session: AccountSession) -> Result<CloudSyncStatus, String> {
        {
            let mut config = self.inner.config.lock();
            if let Some(backend) = config.backends.iter_mut().find(|b| b.id == backend_id) {
                if let Some(current) = backend.account.as_mut() {
                    current.name = session.name;
                    current.picture = session.picture;
                    current.email = session.email;
                    backend.name = format!("Kode account · {}", current.label());
                }
            }
            self.save_config(&config)?;
        }
        Ok(self.status())
    }

    pub async fn palmx_unbind(&self) -> Result<(), String> {
        let (server_url, token) = self.account_token().await?;
        self.inner.account.palmx_unbind(&server_url, &token).await
    }

    /// Forgets the account backend. Another saved backend becomes active.
    pub fn account_sign_out(&self, backend_id: &str) -> Result<CloudSyncStatus, String> {
        let session = self
            .inner
            .config
            .lock()
            .backends
            .iter()
            .find(|backend| backend.id == backend_id)
            .and_then(|backend| backend.account.clone());
        if let (Some(session), Ok(runtime)) = (session, tokio::runtime::Handle::try_current()) {
            let account = self.inner.account.clone();
            runtime.spawn(async move { account.sign_out(&session).await });
        }
        self.remove_account_backend(backend_id)
    }

    fn remove_account_backend(&self, backend_id: &str) -> Result<CloudSyncStatus, String> {
        let restart = {
            let mut config = self.inner.config.lock();
            let before = config.backends.len();
            config.backends.retain(|backend| {
                !(backend.id == backend_id && backend.kind == BackendKind::AccountRelay)
            });
            if config.backends.len() == before {
                return Err("account backend was not found".into());
            }
            if config.active_backend_id.as_deref() == Some(backend_id) {
                config.active_backend_id = config.backends.first().map(|backend| backend.id.clone());
            }
            self.save_config(&config)?;
            config.active_backend_id.is_some()
        };
        self.reset_status_for_active_backend();
        if restart {
            self.restart_agent();
        } else {
            // Stop the current loop without starting another.
            self.inner.generation.fetch_add(1, Ordering::SeqCst);
        }
        Ok(self.status())
    }

    pub fn activate_backend(&self, backend_id: &str) -> Result<CloudSyncStatus, String> {
        {
            let mut config = self.inner.config.lock();
            if !config
                .backends
                .iter()
                .any(|backend| backend.id == backend_id)
            {
                return Err("cloud sync backend was not found".into());
            }
            config.active_backend_id = Some(backend_id.to_string());
            self.save_config(&config)?;
        }
        self.reset_status_for_active_backend();
        self.restart_agent();
        Ok(self.status())
    }

    pub fn upsert_managed_backend(
        &self,
        name: String,
        server_url: String,
        ssh_host: String,
        ssh_port: u16,
        remote_port: u16,
        deployment_kind: String,
        remote_deploy_dir: Option<String>,
    ) -> Result<CloudBackendSummary, String> {
        let server_url = normalize_server_url(&server_url)?;
        let id = {
            let mut config = self.inner.config.lock();
            let existing_id = config
                .backends
                .iter()
                .find(|backend| {
                    backend.server_url == server_url
                        || backend.ssh_host.as_deref() == Some(ssh_host.as_str())
                })
                .map(|backend| backend.id.clone());
            let id = existing_id.unwrap_or_else(|| Uuid::new_v4().to_string());
            if let Some(backend) = config.backends.iter_mut().find(|backend| backend.id == id) {
                backend.name = name;
                backend.server_url = server_url.clone();
                backend.ssh_host = Some(ssh_host);
                backend.ssh_port = Some(ssh_port);
                backend.remote_port = Some(remote_port);
                backend.deployment_kind = Some(deployment_kind);
                backend.remote_deploy_dir = remote_deploy_dir;
                backend.managed = true;
            } else {
                config.backends.push(CloudBackendConfig {
                    id: id.clone(),
                    name,
                    server_url: server_url.clone(),
                    ssh_host: Some(ssh_host),
                    ssh_port: Some(ssh_port),
                    remote_port: Some(remote_port),
                    deployment_kind: Some(deployment_kind),
                    remote_deploy_dir,
                    managed: true,
                    device_id: None,
                    device_token: None,
                    monitor_token: None,
                    command_receipts: VecDeque::new(),
                    kind: BackendKind::SelfHosted,
                    account: None,
                });
            }
            config.active_backend_id = Some(id.clone());
            self.save_config(&config)?;
            id
        };
        self.reset_status_for_active_backend();
        let config = self.inner.config.lock();
        backend_summaries(&config)
            .into_iter()
            .find(|backend| backend.id == id)
            .ok_or_else(|| "deployed backend was not saved".into())
    }

    fn reset_status_for_active_backend(&self) {
        let config = self.inner.config.lock();
        let active = config.active_backend();
        let mut status = self.status_mut();
        status.server_url = active
            .map(|backend| backend.server_url.clone())
            .unwrap_or_default();
        status.device_id = active.and_then(|backend| backend.device_id.clone());
        status.active_backend_id = active.map(|backend| backend.id.clone());
        status.backends = backend_summaries(&config);
        status.state = if active.is_some() {
            "connecting".into()
        } else {
            "not_configured".into()
        };
        status.connected = false;
        status.sync_enabled = false;
        status.binding_count = 0;
        status.last_error = None;
        apply_account(&mut status, active.and_then(|backend| backend.account.as_ref()));
    }

    pub async fn configure_and_create_pairing(
        &self,
        server_url: String,
    ) -> Result<CloudPairingPayload, String> {
        let server_url = normalize_server_url(&server_url)?;
        let switched = {
            let mut config = self.inner.config.lock();
            if config.backends.iter().any(|backend| {
                backend.server_url == server_url && backend.kind == BackendKind::AccountRelay
            }) {
                return Err("account relays pair phones by signing in on the phone".into());
            }
            let backend_id = match config
                .backends
                .iter()
                .find(|backend| backend.server_url == server_url)
            {
                Some(backend) => backend.id.clone(),
                None => {
                    let id = Uuid::new_v4().to_string();
                    config.backends.push(CloudBackendConfig {
                        id: id.clone(),
                        name: backend_name_from_url(&server_url),
                        server_url: server_url.clone(),
                        ssh_host: None,
                        ssh_port: None,
                        remote_port: None,
                        deployment_kind: None,
                        remote_deploy_dir: None,
                        managed: false,
                        device_id: None,
                        device_token: None,
                        monitor_token: None,
                        command_receipts: VecDeque::new(),
                        kind: BackendKind::SelfHosted,
                        account: None,
                    });
                    id
                }
            };
            let switched = config.active_backend_id.as_deref() != Some(backend_id.as_str());
            config.active_backend_id = Some(backend_id);
            self.save_config(&config)?;
            switched
        };
        self.reset_status_for_active_backend();

        let registration = self.ensure_registered().await?;
        if switched || !self.inner.status.lock().connected {
            self.restart_agent();
        }
        let response = self
            .inner
            .client
            .post(format!(
                "{}/api/v1/devices/{}/pairings",
                server_url, registration.device_id
            ))
            .bearer_auth(&registration.device_token)
            .json(&json!({
                "scopes": ["sessions.read", "sessions.content.read", "sessions.send"]
            }))
            .send()
            .await
            .map_err(friendly_network_error)?;
        if !response.status().is_success() {
            return Err(response_error(response).await);
        }
        let pairing = response
            .json::<CloudPairingPayload>()
            .await
            .map_err(|error| format!("invalid pairing response: {error}"))?;
        Ok(pairing)
    }

    fn restart_agent(&self) {
        let generation = self.inner.generation.fetch_add(1, Ordering::SeqCst) + 1;
        if !self.inner.connections_enabled.load(Ordering::Relaxed) {
            return;
        }
        let manager = self.clone();
        tokio::spawn(async move {
            manager.run_agent_loop(generation).await;
        });
    }

    async fn ensure_registered(&self) -> Result<Registration, String> {
        let snapshot = self.inner.config.lock().clone();
        let backend = snapshot
            .active_backend()
            .cloned()
            .ok_or_else(|| "cloud sync server is not configured".to_string())?;
        let server_url = backend.server_url.clone();
        let worker_name = host_name();
        let response = self
            .inner
            .client
            .post(format!("{server_url}/api/v1/devices/register"))
            .json(&json!({
                "installation_id": snapshot.installation_id,
                "name": worker_name,
                "hostname": worker_name,
                "device_token": backend.device_token,
            }))
            .send()
            .await
            .map_err(friendly_network_error)?;
        if !response.status().is_success() {
            return Err(response_error(response).await);
        }
        let registration = response
            .json::<Registration>()
            .await
            .map_err(|error| format!("invalid registration response: {error}"))?;
        {
            let mut config = self.inner.config.lock();
            let current = config
                .backends
                .iter_mut()
                .find(|candidate| candidate.id == backend.id)
                .ok_or_else(|| "cloud sync backend changed during registration".to_string())?;
            current.device_id = Some(registration.device_id.clone());
            current.device_token = Some(registration.device_token.clone());
            self.save_config(&config)?;
        }
        self.status_mut().device_id = Some(registration.device_id.clone());
        Ok(registration)
    }

    async fn run_agent_loop(&self, generation: u64) {
        let mut backoff = Duration::from_secs(1);
        loop {
            if self.inner.generation.load(Ordering::SeqCst) != generation {
                return;
            }
            let started = tokio::time::Instant::now();
            let result = self.run_agent_once(generation).await;
            if self.inner.generation.load(Ordering::SeqCst) != generation {
                return;
            }
            if started.elapsed() >= STABLE_CONNECTION {
                backoff = Duration::from_secs(1);
            }
            match result {
                Ok(()) => {}
                Err(error) => {
                    let mut status = self.status_mut();
                    status.state = "offline".into();
                    status.connected = false;
                    status.sync_enabled = false;
                    status.last_error = Some(error.clone());
                    tracing::warn!(%error, "cloud sync agent disconnected");
                }
            }
            tokio::time::sleep(backoff).await;
            backoff = (backoff * 2).min(Duration::from_secs(30));
        }
    }

    /// Device id and bearer token for the agent socket. Self-hosted servers
    /// register the installation; account relays use the owner's token and
    /// name the desktop by its installation id.
    async fn agent_credentials(&self) -> Result<(String, String, BackendKind), String> {
        let (backend, installation_id) = {
            let config = self.inner.config.lock();
            let backend = config
                .active_backend()
                .cloned()
                .ok_or_else(|| "cloud sync server is not configured".to_string())?;
            (backend, config.installation_id.clone())
        };
        if backend.kind == BackendKind::SelfHosted {
            let registration = self.ensure_registered().await?;
            return Ok((registration.device_id, registration.device_token, backend.kind));
        }
        if backend.account.is_none() {
            return Err("sign in to the account relay first".into());
        }
        let session = self.fresh_session(&backend.id).await?;
        self.status_mut().device_id = Some(installation_id.clone());
        Ok((installation_id, session.access_token, backend.kind))
    }

    async fn run_agent_once(&self, generation: u64) -> Result<(), String> {
        let (device_id, token, kind) = self.agent_credentials().await?;
        if self.inner.generation.load(Ordering::SeqCst) != generation {
            return Ok(());
        }
        let server_url = self
            .inner
            .config
            .lock()
            .active_backend()
            .map(|backend| backend.server_url.clone())
            .ok_or_else(|| "cloud sync server is not configured".to_string())?;
        let encode = |value: &str| url::form_urlencoded::byte_serialize(value.as_bytes()).collect::<String>();
        let mut agent_url = format!("{server_url}/api/v1/agent/ws?device_id={}", encode(&device_id));
        if kind == BackendKind::AccountRelay {
            agent_url.push_str(&format!("&name={}", encode(&host_name())));
        }
        let ws_url = websocket_url(&agent_url)?;
        let mut request = ws_url
            .into_client_request()
            .map_err(|error| format!("invalid WebSocket request: {error}"))?;
        request.headers_mut().insert(
            "Authorization",
            HeaderValue::from_str(&format!("Bearer {token}"))
                .map_err(|_| "invalid device token".to_string())?,
        );
        {
            let mut status = self.status_mut();
            status.state = "connecting".into();
            status.last_error = None;
        }
        let (socket, _) = connect_async(request)
            .await
            .map_err(|error| format!("WebSocket connect failed: {error}"))?;
        let health = if kind == BackendKind::AccountRelay {
            self.inner.client.get(format!("{server_url}/healthz"))
                .timeout(Duration::from_secs(2)).send().await.ok()
        } else {
            None
        };
        let health = match health.and_then(|response| response.error_for_status().ok()) {
            Some(response) => response.json::<Value>().await.ok(),
            None => None,
        };
        let supports = |feature: &str| health.as_ref()
            .and_then(|health| health["capabilities"].as_array())
            .is_some_and(|capabilities| capabilities.iter().any(|cap| cap == feature));
        self.run_agent_socket(
            socket, generation, device_id, kind,
            supports(kode_relay_protocol::FEATURE_DEVICE_SUMMARY),
            supports(kode_relay_protocol::FEATURE_PA_ACTIVITY_SYNC),
        ).await
    }

    async fn run_agent_socket<S>(
        &self,
        mut socket: tokio_tungstenite::WebSocketStream<S>,
        generation: u64,
        device_id: String,
        kind: BackendKind,
        supports_pa_summary: bool,
        supports_pa_activity: bool,
    ) -> Result<(), String>
    where
        S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
    {
        {
            let mut status = self.status_mut();
            status.connected = true;
            status.state = idle_state(kind).into();
            status.last_error = None;
        }
        let relay = Arc::clone(&self.inner.ctx.peer_relay);
        // Every exit path (error, generation change) disconnects relay links.
        struct Detach(Arc<crate::messaging::PeerRelay>);
        impl Drop for Detach {
            fn drop(&mut self) {
                self.0.detach();
            }
        }
        let mut peer_frames = relay.attach(&device_id);
        let _detach = Detach(relay.clone());
        let mut declared = relay.declaration();
        let mut declarations = relay.subscribe();
        self.send_metadata_hello(&mut socket).await?;
        let mut setup_tasks = futures_util::stream::FuturesUnordered::<
            tokio::task::JoinHandle<serde_json::Result<String>>,
        >::new();
        let mut sync_enabled = false;
        let mut snapshotted_session_ids = HashSet::new();
        // Both centers request conversation pages via setup.request. Never
        // drain retained history into the same socket that carries commands.
        let mut tracker = kode_protocol::StreamTracker::new(self.inner.ctx.bus.latest_seq());
        let mut events = self.inner.ctx.bus.subscribe();
        let mut workspace_revision = self.inner.ctx.runtimes.workbench_store.lock().upgrade()
            .map(|store| store.subscribe_workspace_revision());
        let mut heartbeat = tokio::time::interval(Duration::from_secs(20));
        heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        if kind==BackendKind::AccountRelay && supports_pa_summary {
            let ctx=self.inner.ctx.clone();
            let hub=ctx.node_hub.lock().upgrade();
            if let Some(hub)=hub{
                tokio::spawn(async move{crate::messaging::pa_home::exchange(&ctx,&hub,true).await;});
            }
        }
        let mut pa_epoch = None;
        let mut pa_renew = tokio::time::interval(Duration::from_millis(
            kode_relay_protocol::PA_LEASE_RENEW_INTERVAL_MS as u64,
        ));
        pa_renew.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut pa_activity = tokio::time::interval(Duration::from_secs(2));
        pa_activity.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut sent_activity = None;
        let mut pa_summary = tokio::time::interval(Duration::from_secs(60));
        pa_summary.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

        loop {
            if self.inner.generation.load(Ordering::SeqCst) != generation {
                let _ = socket.close(None).await;
                return Ok(());
            }
            tokio::select! {
                _ = pa_renew.tick(), if pa_epoch.is_some() => {
                    let frame = kode_relay_protocol::AgentFrame::PaLeaseRenew {
                        pa_epoch: pa_epoch.expect("PA lease renewal requires an epoch"),
                    };
                    let raw = serde_json::to_string(&frame).map_err(|error| error.to_string())?;
                    socket.send(Message::Text(raw)).await
                        .map_err(|error| format!("WebSocket send failed: {error}"))?;
                }
                _ = pa_activity.tick(), if supports_pa_activity => {
                    if let Some(batch) = crate::messaging::pa_local::activity_batch(&self.inner.ctx).await {
                        if !batch.0.is_empty() && sent_activity.as_ref() != Some(&batch) {
                            let (episodes, threads) = batch.clone();
                            let frame = kode_relay_protocol::AgentFrame::PaEpisodeUpsert { episodes, threads };
                            let raw = serde_json::to_string(&frame).map_err(|error| error.to_string())?;
                            socket.send(Message::Text(raw)).await
                                .map_err(|error| format!("WebSocket send failed: {error}"))?;
                            sent_activity = Some(batch);
                        }
                    }
                }
                _ = async {
                    tokio::select! {
                        _ = pa_summary.tick() => {}
                        _ = self.inner.pa_changed.notified() => {}
                    }
                }, if kind == BackendKind::AccountRelay && supports_pa_summary => {
                    crate::messaging::ext::flush_pa_proposals(&self.inner.ctx).await;
                    crate::messaging::pa_local::refresh_cloud_profile(&self.inner.ctx).await;
                    let claim = self.inner.pa_claim_primary.swap(false, Ordering::SeqCst);
                    let frame = pa_summary_frame(&self.inner.ctx, &device_id, claim);
                    let raw = serde_json::to_string(&frame).map_err(|error| error.to_string())?;
                    if let Err(error) = socket.send(Message::Text(raw)).await {
                        if claim && self.inner.generation.load(Ordering::SeqCst) == generation {
                            self.inner.pa_claim_primary.store(true, Ordering::SeqCst);
                        }
                        return Err(format!("WebSocket send failed: {error}"));
                    }
                }
                Some(result) = setup_tasks.next(), if !setup_tasks.is_empty() => {
                    let raw = result
                        .map_err(|error| format!("Desktop setup task failed: {error}"))?
                        .map_err(|error| format!("Invalid setup response: {error}"))?;
                    socket.send(Message::Text(raw)).await
                        .map_err(|error| format!("WebSocket send failed: {error}"))?;
                }
                inbound = socket.next() => {
                    let Some(inbound) = inbound else { return Err("server closed the WebSocket".into()); };
                    let inbound = inbound.map_err(|error| format!("WebSocket receive failed: {error}"))?;
                    match inbound {
                        Message::Text(raw) => {
                            let frame: ServerFrame = serde_json::from_str(&raw)
                                .map_err(|error| format!("invalid server frame: {error}"))?;
                            match frame {
                                ServerFrame::Hello { sync_enabled: enabled, binding_count }
                                | ServerFrame::BindingChanged { sync_enabled: enabled, binding_count } => {
                                    sync_enabled = enabled;
                                    self.set_binding_status(kind, enabled, binding_count);
                                    if enabled {
                                        snapshotted_session_ids = self.send_snapshot(&mut socket).await?;
                                    } else {
                                        snapshotted_session_ids.clear();
                                    }
                                }
                                ServerFrame::PairingBound { binding_count } => {
                                    sync_enabled = true;
                                    self.set_binding_status(kind, true, binding_count);
                                    snapshotted_session_ids = self.send_snapshot(&mut socket).await?;
                                }
                                ServerFrame::Command { command_id, local_session_id, kind, payload, expires_at } => {
                                    self.handle_command(
                                        &mut socket,
                                        command_id,
                                        local_session_id,
                                        kind,
                                        payload,
                                        expires_at,
                                    ).await?;
                                }
                                ServerFrame::SetupRequest { request_id, kind, payload, expires_at } => {
                                    let mobile_pa = kind == kode_relay_protocol::SETUP_KIND_PA_MOBILE;
                                    let pa_setup = mobile_pa || matches!(kind.as_str(),
                                        "pa.team.proposals.list" | "pa.team.proposals.review"
                                        | "pa.documents" | "pa.revisions.list" | "pa.revisions.revert" | "pa.threads.rotate");
                                    if (mobile_pa && (!sync_enabled || self.inner.config.lock().active_backend()
                                        .is_none_or(|backend| backend.kind != BackendKind::SelfHosted)))
                                        || (!sync_enabled && kind != "worker_inventory" && !pa_setup)
                                        || expires_at <= now_ms()
                                        || setup_tasks.len() >= MAX_SETUP_TASKS
                                    {
                                        send_json(&mut socket, &json!({
                                            "type":"setup.result", "request_id": request_id,
                                            "boot_id":self.inner.boot_id, "status":409,
                                            "body":{"error":"setup_unavailable", "detail":"Desktop is unavailable or busy; retry shortly"},
                                        })).await?;
                                        continue;
                                    }
                                    // Persist acceptance before spawning. An interrupted create is
                                    // uncertain and must never be replayed after a reconnect.
                                    if kind == "create_session" && !payload["idempotency_key"].as_str()
                                        .is_some_and(|key| key.starts_with(kode_relay_protocol::DISPATCH_CREATE_KEY_PREFIX))
                                    {
                                        let seen = self.inner.config.lock().active_backend()
                                            .is_some_and(|backend| backend.command_receipts.iter().any(|r| r.id == request_id));
                                        if seen {
                                            send_json(&mut socket, &json!({
                                                "type":"setup.result", "request_id":request_id,
                                                "boot_id":self.inner.boot_id, "status":504,
                                                "body":{"error":"creation_unconfirmed", "detail":"Creation was already accepted; inspect the session list"},
                                            })).await?;
                                            continue;
                                        }
                                        self.record_command(&request_id, "accepted")?;
                                    }
                                    let ctx = Arc::clone(&self.inner.ctx);
                                    let boot_id = self.inner.boot_id.clone();
                                    let headless = self.inner.headless.load(Ordering::Relaxed);
                                    setup_tasks.push(tokio::spawn(async move {
                                        let explicit_headless = payload["runtime"]
                                            .as_str()
                                            .is_some_and(|r| {
                                                matches!(
                                                    r.trim().to_ascii_lowercase().as_str(),
                                                    "headless" | "local"
                                                )
                                            });
                                        let (status, body) = if headless
                                            && !pa_setup
                                            && kind != kode_relay_protocol::SETUP_KIND_HISTORY
                                            && (explicit_headless || !(ctx.runtimes.available("dsh")
                                                || ctx.runtimes.available("gui")))
                                        {
                                            crate::mobile_setup::execute(ctx, &kind, payload).await
                                        } else {
                                            crate::mobile_setup::execute_hosted(ctx, &kind, payload).await
                                        };
                                        // Encode potentially large history/image bodies in the
                                        // setup task, without cloning them in the socket loop.
                                        serde_json::to_string(&kode_relay_protocol::AgentFrame::SetupResult {
                                            request_id, boot_id, status, body,
                                        })
                                    }));
                                }
                                ServerFrame::PaLeaseGranted { pa_epoch: epoch, lease_expires_at_ms, pending_inbox, runtime_update, .. } => {
                                    if kind == BackendKind::AccountRelay
                                        && lease_expires_at_ms > crate::now_ms() as i64
                                        && pa_epoch.is_none_or(|current| epoch >= current)
                                    {
                                        pa_epoch = Some(epoch);
                                        let had_runtime_update = runtime_update.is_some();
                                        if let Some(update) = runtime_update {
                                            if let Err(error) = crate::messaging::pa_local::accept_runtime(&self.inner.ctx, update).await {
                                                tracing::warn!(?error, "PA runtime update failed");
                                                continue;
                                            }
                                        }
                                        let message_ids = crate::messaging::pa_local::accept_inbox(
                                            &self.inner.ctx, pending_inbox, lease_expires_at_ms,
                                        ).await;
                                        let had_messages = !message_ids.is_empty();
                                        if had_runtime_update || had_messages {
                                            let frame = pa_summary_frame(&self.inner.ctx, &device_id, false);
                                            let raw = serde_json::to_string(&frame).map_err(|error| error.to_string())?;
                                            socket.send(Message::Text(raw)).await
                                                .map_err(|error| format!("WebSocket send failed: {error}"))?;
                                        }
                                        if had_messages {
                                            let (active_session_id, active_session) = pa_session_snapshot(&self.inner.ctx, crate::messaging::pa_local::active_session_id(&self.inner.ctx));
                                            let frame = kode_relay_protocol::AgentFrame::PaInboxAck {
                                                pa_epoch: epoch, message_ids,
                                                active_session_id,
                                                active_session,
                                            };
                                            let raw = serde_json::to_string(&frame).map_err(|error| error.to_string())?;
                                            socket.send(Message::Text(raw)).await
                                                .map_err(|error| format!("WebSocket send failed: {error}"))?;
                                        }
                                    }
                                }
                                ServerFrame::PaLeaseRevoked { current_epoch, .. } => {
                                    if pa_epoch.is_some_and(|epoch| current_epoch >= epoch) {
                                        pa_epoch = None;
                                    }
                                }
                                ServerFrame::GlobalSnapshotUpdated { .. } => {}
                                ServerFrame::ConfigSync(patch) => {
                                    if kind == BackendKind::AccountRelay {
                                        let hub = self.inner.ctx.node_hub.lock().upgrade();
                                        if let Some(hub) = hub {
                                            if let Err(error) = crate::messaging::delegation_roles::apply_pa_config(
                                                &hub, &device_id, patch,
                                            ) {
                                                tracing::warn!(%error, "PA configuration rejected");
                                            }
                                        }
                                    }
                                }
                                ServerFrame::Pong => {}
                                // Optional stream heartbeat (`stream.heartbeat`
                                // capability); `ping`/`pong` remain frozen.
                                ServerFrame::Heartbeat { .. } => {}
                                frame @ (ServerFrame::PeerFrame { .. }
                                | ServerFrame::PeerState { .. }
                                | ServerFrame::PeerUnsupported { .. }) => {
                                    relay.deliver(&frame);
                                }
                            }
                        }
                        Message::Ping(value) => socket.send(Message::Pong(value)).await
                            .map_err(|error| format!("WebSocket pong failed: {error}"))?,
                        Message::Close(_) => return Err("server closed the WebSocket".into()),
                        _ => {}
                    }
                }
                event = events.recv(), if sync_enabled => {
                    match event {
                        Ok(event)
                            if event.session_id == 0
                                && matches!(
                                    event.r#type.as_str(),
                                    "memory.pending" | "bot.board.updated" | "activity.updated"
                                ) =>
                        {
                            if let Some(seq) = event.seq {
                                if !tracker.should_deliver(seq) {
                                    continue;
                                }
                            }
                            self.send_event(&mut socket, event).await?;
                        }
                        Ok(event) => {
                            // Events queued before a snapshot resync
                            // carry a stale semantic seq and must not replay
                            // over the fresh state.
                            if let Some(seq) = event.seq {
                                if !tracker.should_deliver(seq) {
                                    continue;
                                }
                            }
                            // A session may be created after the connection's initial hello.
                            // Refresh the snapshot before its first event so the center can
                            // allocate the cloud session id before persisting that event.
                            if !snapshotted_session_ids.contains(&event.session_id) {
                                snapshotted_session_ids = self.send_snapshot(&mut socket).await?;
                            }
                            if snapshotted_session_ids.contains(&event.session_id) {
                                let mut event = event;
                                if matches!(event.r#type.as_str(), "session.status" | "session.updated" | "session.created")
                                    && event.payload["status"] == "exited"
                                    && crate::messaging::pa_local::active_session_id(&self.inner.ctx)
                                        .as_deref() == Some(event.session_id.to_string().as_str())
                                {
                                    if let Some(mut dto) = self.inner.ctx.runtimes.snapshot(event.session_id) {
                                        crate::messaging::pa_local::project_reserved_session(
                                            &self.inner.ctx, event.session_id, &mut dto,
                                        );
                                        if dto["status"] != "exited" {
                                            event.payload["status"] = dto["status"].take();
                                        }
                                    }
                                }
                                self.send_event(&mut socket, event).await?;
                            } else {
                                tracing::debug!(
                                    local_session_id = event.session_id,
                                    "cloud sync skipped event for a session absent from the snapshot"
                                );
                            }
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                            tracker.on_snapshot(self.inner.ctx.bus.latest_seq());
                            snapshotted_session_ids = self.send_snapshot(&mut socket).await?;
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                            return Err("local event bus closed".into());
                        }
                    }
                }
                Some(frame) = peer_frames.recv() => {
                    let value = serde_json::to_value(&frame)
                        .map_err(|error| format!("invalid peer frame: {error}"))?;
                    send_json(&mut socket, &value).await?;
                }
                changed = declarations.changed() => {
                    if changed.is_err() { return Err("peer relay closed".into()); }
                    // A messaging hub that starts (or toggles cloud peers) after
                    // this socket connected re-declares `peer.link.v1`.
                    let current = relay.declaration();
                    if current != declared {
                        declared = current;
                        if sync_enabled {
                            snapshotted_session_ids = self.send_snapshot(&mut socket).await?;
                        } else {
                            self.send_metadata_hello(&mut socket).await?;
                        }
                    }
                }
                changed = async {
                    match workspace_revision.as_mut() {
                        Some(revision) => revision.changed().await,
                        None => std::future::pending().await,
                    }
                }, if sync_enabled => {
                    if changed.is_ok() {
                        snapshotted_session_ids = self.send_snapshot(&mut socket).await?;
                    } else {
                        workspace_revision = None;
                    }
                }
                _ = heartbeat.tick() => {
                    if sync_enabled {
                        snapshotted_session_ids = self.send_snapshot(&mut socket).await?;
                    }
                    send_json(&mut socket, &json!({"type":"ping"})).await?;
                }
            }
        }
    }

    fn set_binding_status(&self, kind: BackendKind, enabled: bool, binding_count: u64) {
        let mut status = self.status_mut();
        status.connected = true;
        status.sync_enabled = enabled;
        status.binding_count = binding_count;
        status.state = if enabled { "syncing" } else { idle_state(kind) }.into();
        status.last_error = None;
    }

    async fn send_snapshot<S>(&self, socket: &mut S) -> Result<HashSet<u64>, String>
    where
        S: SinkExt<Message> + Unpin,
        S::Error: std::fmt::Display,
    {
        let ctx = &self.inner.ctx;
        let mut sessions = session_snapshots(ctx);
        // Preserve a DSH PA reservation across directory refreshes while
        // its runtime still reports the pre-first-turn status as exited.
        if let Some(id) = crate::messaging::pa_local::active_session_id(ctx)
            .and_then(|id| id.parse::<u64>().ok())
            .filter(|id| !sessions.iter().any(|row| row["local_id"] == *id))
        {
            if let Some(mut dto) = ctx.runtimes.snapshot(id) {
                crate::messaging::pa_local::project_reserved_session(ctx, id, &mut dto);
                if dto["status"] != "exited" && dto["runtime_online"] == true && dto["archived"] != true {
                    sessions.push(json!({"local_id": id, "dto": dto}));
                }
            }
        }
        let session_ids = snapshot_session_ids(&sessions);
        send_json(
            socket,
            &json!({
                "type": "hello",
                "boot_id": self.inner.boot_id,
                "sessions": sessions,
                "kode_version": env!("CARGO_PKG_VERSION"),
                "os": std::env::consts::OS,
                "arch": std::env::consts::ARCH,
                "canonical_node_id": self.installation_id(),
                "os_arch": node_os_arch(),
                "repos": registered_repo_slugs(&self.inner.ctx).await,
                "capabilities": self.agent_capabilities(),
                "messaging_node_id": self.inner.ctx.peer_relay.declaration(),
            }),
        )
        .await?;
        Ok(session_ids)
    }

    /// Capabilities declared in every agent hello. `peer.link.v1` is added only
    /// while a messaging hub has enabled cloud peers, so a desktop without one
    /// is never offered forwarded frames it cannot route.
    fn agent_capabilities(&self) -> Vec<String> {
        let mut capabilities = machine_capabilities();
        capabilities.push(kode_relay_protocol::FEATURE_SETUP_HISTORY.into());
        if self.inner.config.lock().active_backend().is_some_and(|backend| backend.kind == BackendKind::SelfHosted) {
            capabilities.push(kode_relay_protocol::FEATURE_PA_MOBILE_PROXY.into());
        }
        if self.inner.ctx.node_hub.lock().upgrade().is_some() {
            capabilities.push(kode_relay_protocol::FEATURE_DISPATCH_CREATE.into());
            capabilities.push(kode_relay_protocol::FEATURE_PA_HOST.into());
            capabilities.push(kode_relay_protocol::FEATURE_PA_PARTNER_COMMS.into());
            capabilities.push(kode_relay_protocol::FEATURE_PA_GIT.into());
            capabilities.push(kode_relay_protocol::FEATURE_PA_CONFIG.into());
            capabilities.push(kode_relay_protocol::FEATURE_PA_REFLECTIONS.into());
            capabilities.push(kode_relay_protocol::FEATURE_PA_SESSION_ROTATE.into());
        }
        if self.inner.ctx.peer_relay.declaration().is_some() {
            capabilities.push(kode_relay_protocol::FEATURE_PEER_LINK.into());
        }
        capabilities
    }

    async fn send_metadata_hello<S>(&self, socket: &mut S) -> Result<(), String>
    where
        S: SinkExt<Message> + Unpin,
        S::Error: std::fmt::Display,
    {
        send_json(
            socket,
            &json!({
                "type": "hello",
                "boot_id": self.inner.boot_id,
                "sessions": [],
                "kode_version": env!("CARGO_PKG_VERSION"),
                "os": std::env::consts::OS,
                "arch": std::env::consts::ARCH,
                "canonical_node_id": self.installation_id(),
                "os_arch": node_os_arch(),
                "repos": registered_repo_slugs(&self.inner.ctx).await,
                "capabilities": self.agent_capabilities(),
                "messaging_node_id": self.inner.ctx.peer_relay.declaration(),
            }),
        )
        .await
    }

    async fn send_event<S>(&self, socket: &mut S, mut event: crate::EventEnvelope) -> Result<(), String>
    where
        S: SinkExt<Message> + Unpin,
        S::Error: std::fmt::Display,
    {
        if crate::messaging::pa_local::is_incognito(&event.session_id.to_string()) { return Ok(()); }
        // Raw terminal frames are high-volume transport data and are not part
        // of the mobile semantic timeline. Sending them can crowd real
        // messages out of bounded history pages and overload the mobile WS.
        if matches!(event.r#type.as_str(), "pty_bytes" | "shell.pty_bytes") {
            return Ok(());
        }
        if matches!(event.r#type.as_str(), "session.created" | "session.updated") {
            let mut snapshots = [json!({"local_id": event.session_id, "dto": event.payload})];
            project_mobile_workspaces(&self.inner.ctx, &mut snapshots);
            event.payload = snapshots[0]["dto"].take();
        }
        send_json(
            socket,
            &json!({
                "type": "event",
                "boot_id": self.inner.boot_id,
                "local_session_id": event.session_id,
                "event": event,
            }),
        )
        .await
    }

    async fn handle_command<S>(
        &self,
        socket: &mut S,
        command_id: String,
        local_session_id: u64,
        kind: String,
        payload: Value,
        expires_at: u64,
    ) -> Result<(), String>
    where
        S: SinkExt<Message> + Unpin,
        S::Error: std::fmt::Display,
    {
        if kind == crate::mobile_setup::PARTNER_CREATE_SESSION {
            return self.send_command_result(socket, &command_id, "failed", Some("unsupported runtime command")).await;
        }
        if expires_at < now_ms() {
            return self
                .send_command_result(socket, &command_id, "expired", Some("command expired"))
                .await;
        }
        let prior_receipt = {
            let config = self.inner.config.lock();
            config
                .active_backend()
                .and_then(|backend| {
                    backend
                        .command_receipts
                        .iter()
                        .find(|receipt| receipt.id == command_id)
                })
                .cloned()
        };
        if let Some(receipt) = prior_receipt {
            let (status, error) = if receipt.status == "executed" {
                ("executed", None)
            } else {
                (
                    "failed",
                    Some("previous execution outcome unknown; command was not replayed"),
                )
            };
            return self
                .send_command_result(socket, &command_id, status, error)
                .await;
        }

        self.record_command(&command_id, "accepted")?;
        self.send_command_result(socket, &command_id, "accepted", None)
            .await?;
        let has_local_session = self
            .inner
            .ctx
            .sessions
            .lock()
            .contains_key(&local_session_id);
        let result = if self.inner.ctx.runtimes.contains(local_session_id) {
            self.inner
                .ctx
                .runtimes
                .command(local_session_id, &kind, payload.clone(), &command_id)
                .await
                .map_err(|e| e.to_string())
        } else if kind == "delete" && !has_local_session {
            Ok(Value::Null)
        } else {
            execute_local_command(&self.inner.ctx, local_session_id, &kind, payload).await.map(|()| Value::Null)
        };
        match result {
            Ok(value) => {
                self.record_command(&command_id, "executed")?;
                send_json(socket, &json!({
                    "type": "command.result",
                    "command_id": command_id,
                    "status": "executed",
                    "delivery": value.get("delivery"),
                    "item_id": value.get("item_id"),
                })).await
            }
            Err(error) => {
                self.record_command(&command_id, "failed")?;
                self.send_command_result(socket, &command_id, "failed", Some(&error))
                    .await
            }
        }
    }

    async fn send_command_result<S>(
        &self,
        socket: &mut S,
        command_id: &str,
        status: &str,
        error: Option<&str>,
    ) -> Result<(), String>
    where
        S: SinkExt<Message> + Unpin,
        S::Error: std::fmt::Display,
    {
        send_json(
            socket,
            &json!({
                "type": "command.result",
                "command_id": command_id,
                "status": status,
                "error": error,
            }),
        )
        .await
    }

    fn record_command(&self, command_id: &str, status: &str) -> Result<(), String> {
        let mut config = self.inner.config.lock();
        let receipts = &mut config
            .active_backend_mut()
            .ok_or_else(|| "cloud sync server is not configured".to_string())?
            .command_receipts;
        if let Some(receipt) = receipts.iter_mut().find(|receipt| receipt.id == command_id) {
            receipt.status = status.into();
        } else {
            receipts.push_back(CommandReceipt {
                id: command_id.into(),
                status: status.into(),
            });
        }
        while receipts.len() > MAX_COMMAND_RECEIPTS {
            receipts.pop_front();
        }
        self.save_config(&config)
    }
}

#[derive(Debug, Deserialize)]
struct Registration {
    device_id: String,
    device_token: String,
}

fn native_rows(ctx: &crate::Ctx) -> Vec<Value> {
    ctx
        .sessions
        .lock()
        .values()
        .filter(|session| {
            !crate::messaging::pa_local::is_incognito(&session.id.to_string())
                && (session.pty.as_ref().is_some_and(|pty| pty.is_alive())
                || ctx.acp.get(session.id).is_some()
                || session.args.iter().any(|arg| arg == "--acp"))
                && !matches!(
                    session.state.status,
                    kode_core::session::state::Status::Exited(_)
                )
        })
        .map(|session| {
            let status = match session.state.status {
                kode_core::session::state::Status::Starting => "starting",
                kode_core::session::state::Status::Idle => "idle",
                kode_core::session::state::Status::Busy => "busy",
                kode_core::session::state::Status::Exited(_) => "exited",
            };
            let mut snapshot = json!({
                "local_id": session.id,
                "dto": {
                    "id": session.id,
                    "backend_key": session.backend_key,
                    "transport_kind": if session.args == ["--acp"] { "acp" } else { "pty" },
                    "title": session.state.title,
                    "model": session.state.model,
                    "reasoning_effort": session.state.reasoning_effort,
                    "status": status,
                    "cwd": session.cwd.to_string_lossy(),
                    "session_uuid": session.session_id,
                    "tokens": {
                        "total": session.state.tokens.unwrap_or(0),
                        "input": session.state.tokens_input.unwrap_or(0),
                        "output": session.state.tokens_output.unwrap_or(0),
                        "cached": session.state.tokens_cached.unwrap_or(0),
                    },
                    "context_pct": Value::Null,
                    "cost_usd": session.state.cost_usd,
                }
            });
            if let Some(fields) = crate::permission_snapshot(ctx, session).as_object() {
                snapshot["dto"].as_object_mut().unwrap().extend(fields.clone());
            }
            snapshot
        })
        .collect()
}

/// GUI publication is a source for the shared directory, not a consumer of
/// its projected identities or of sessions already owned by other runtimes.
fn pa_summary_frame(ctx: &crate::Ctx, device_id: &str, claim_primary: bool) -> kode_relay_protocol::AgentFrame {
    let (id, runtime, runtime_revision) = crate::messaging::pa_local::runtime_snapshot(ctx);
    let (active_session_id, active_session) = pa_session_snapshot(ctx, id);
    let hub = ctx.node_hub.lock().upgrade();
    let config_versions = ["pa-dod", "delegation-roles"].into_iter().filter_map(|kind| {
        let stored = hub.as_ref()?.store.document(&format!("pa-config-version:{device_id}:{kind}")).ok()?;
        Some((kind.to_owned(), stored["value"].as_i64()?))
    }).collect();
    let summary = crate::messaging::pa_local::device_summary(ctx, device_id);
    let mut partner_sessions: Vec<_> = session_snapshots(ctx).into_iter().filter_map(|mut row| {
        let local_id = row["local_id"].as_u64()?;
        let dto = row["dto"].take();
        if dto["status"] == "exited" || !summary.partners.iter().any(|partner| {
            dto["bot_id"].as_str() == Some(&partner.bot_id)
        }) {
            return None;
        }
        Some(kode_relay_protocol::AgentSession { local_id, dto })
    }).collect();
    if let Some((local_id, dto)) = active_session_id.as_deref()
        .and_then(|id| id.parse().ok()).zip(active_session.as_ref())
    {
        partner_sessions.push(kode_relay_protocol::AgentSession { local_id, dto: dto.clone() });
    }
    kode_relay_protocol::AgentFrame::DeviceSummary(kode_relay_protocol::DeviceStateSummary {
        claim_primary,
        partner_sessions: Some(partner_sessions),
        active_session_id,
        active_session,
        runtime,
        runtime_revision,
        config_versions,
        ..summary
    })
}

fn pa_session_snapshot(ctx: &crate::Ctx, id: Option<String>) -> (Option<String>, Option<Value>) {
    let Some(id) = id else {
        return (None, None);
    };
    let local_id = id.parse::<u64>().ok();
    let snapshot = session_snapshots(ctx).into_iter().find(|row| {
        row["local_id"].as_u64() == local_id && row["dto"]["status"] != "exited"
    }).map(|mut row| row["dto"].take()).or_else(|| {
        let id = local_id?;
        let mut dto = ctx.runtimes.snapshot(id)?;
        crate::messaging::pa_local::project_reserved_session(ctx, id, &mut dto);
        (dto["status"] != "exited").then_some(dto)
    });
    (snapshot.as_ref().map(|_| id), snapshot)
}

pub fn native_session_snapshots(ctx: &crate::Ctx) -> Vec<Value> {
    dedupe_session_snapshots(native_rows(ctx))
}

pub fn session_snapshots(ctx: &crate::Ctx) -> Vec<Value> {
    let mut snapshots = native_rows(ctx);
    snapshots.extend(
        ctx.runtimes
            .directory(None, true)
            .into_iter()
            .filter(|s| {
                s["dto"]["status"] != "exited"
                    && (s["dto"]["runtime"] != "gui"
                        || s["dto"]["owner_alive"] == true)
            }),
    );
    let mut snapshots = dedupe_session_snapshots(snapshots);
    project_mobile_workspaces(ctx, &mut snapshots);
    snapshots.retain(|row| row["dto"]["archived"] != true);
    if let Some(hub) = ctx.node_hub.lock().upgrade() {
        hub.annotate_messaging_sessions(&mut snapshots);
    }
    snapshots
}

fn snapshot_rank(snapshot: &Value) -> (u8, u8, u64, u64) {
    let local_id = snapshot["local_id"].as_u64().unwrap_or(0);
    (
        u8::from(local_id < (1 << 40)),
        u8::from(snapshot["dto"]["owner_alive"] == true),
        snapshot["dto"]["native_process_id"].as_u64().unwrap_or(0),
        local_id,
    )
}

fn dedupe_session_snapshots(snapshots: Vec<Value>) -> Vec<Value> {
    let mut slots: Vec<_> = snapshots.into_iter().map(Some).collect();
    let mut canonical = HashMap::<String, usize>::new();
    for index in 0..slots.len() {
        let Some(snapshot) = slots[index].as_ref() else {
            continue;
        };
        let Some(session_uuid) = snapshot["dto"]["session_uuid"]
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
        let replace = snapshot_rank(snapshot)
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

fn project_mobile_workspaces(ctx: &crate::Ctx, snapshots: &mut [Value]) {
    crate::messaging::project_ctx_sessions(ctx, snapshots);
}

fn snapshot_session_ids(sessions: &[Value]) -> HashSet<u64> {
    sessions
        .iter()
        .filter_map(|session| session.get("local_id").and_then(Value::as_u64))
        .collect()
}

async fn send_json<S>(socket: &mut S, value: &Value) -> Result<(), String>
where
    S: SinkExt<Message> + Unpin,
    S::Error: std::fmt::Display,
{
    socket
        .send(Message::Text(value.to_string()))
        .await
        .map_err(|error| format!("WebSocket send failed: {error}"))
}

fn config_path() -> PathBuf {
    if let Some(path) = std::env::var_os("KODE_CLOUD_SYNC_CONFIG") {
        return PathBuf::from(path);
    }
    dirs::config_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("kode")
        .join("cloud-sync.json")
}

fn headless_config_path() -> PathBuf {
    let path = config_path();
    let legacy = dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".kode")
        .join("cloud-sync.json");
    if let Err(error) = adopt_legacy_headless_config(&path, &legacy) {
        tracing::warn!(%error, "legacy cloud sync config not adopted");
    }
    path
}

/// Copy the config an earlier headless build kept in `~/.kode` to `path`.
/// Nothing is copied unless `path` is missing and the legacy file parses, so a
/// config the desktop already owns always wins.
fn adopt_legacy_headless_config(path: &Path, legacy: &Path) -> Result<bool, String> {
    if path.exists() {
        return Ok(false);
    }
    let Some(config) = load_config(legacy) else {
        return Ok(false);
    };
    save_config(path, &config)?;
    Ok(true)
}

/// Exclusive lock beside the config, held for one refresh. Released on drop.
async fn lock_refresh(config_path: &Path) -> Result<std::fs::File, String> {
    use fs2::FileExt;
    let path = config_path.with_extension("refresh.lock");
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| format!("create refresh lock directory: {error}"))?;
    }
    tokio::task::spawn_blocking(move || {
        let file = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(&path)
            .map_err(|error| format!("open refresh lock: {error}"))?;
        file.lock_exclusive().map_err(|error| format!("lock refresh: {error}"))?;
        Ok(file)
    })
    .await
    .map_err(|error| format!("refresh lock task failed: {error}"))?
}

fn load_config(path: &Path) -> Option<CloudSyncConfig> {
    let raw = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

fn migrate_legacy_backend(config: &mut CloudSyncConfig) {
    if config.backends.is_empty() {
        if let Some(server_url) = config.server_url.take() {
            let id = Uuid::new_v4().to_string();
            config.backends.push(CloudBackendConfig {
                id: id.clone(),
                name: backend_name_from_url(&server_url),
                server_url,
                ssh_host: None,
                ssh_port: None,
                remote_port: None,
                deployment_kind: None,
                remote_deploy_dir: None,
                managed: false,
                device_id: config.device_id.take(),
                device_token: config.device_token.take(),
                monitor_token: None,
                command_receipts: std::mem::take(&mut config.command_receipts),
                kind: BackendKind::SelfHosted,
                account: None,
            });
            config.active_backend_id = Some(id);
        }
    }
    if config
        .active_backend_id
        .as_ref()
        .is_some_and(|id| !config.backends.iter().any(|backend| &backend.id == id))
    {
        config.active_backend_id = config.backends.first().map(|backend| backend.id.clone());
    }
    if config.active_backend_id.is_none() {
        config.active_backend_id = config.backends.first().map(|backend| backend.id.clone());
    }
}

fn backend_summaries(config: &CloudSyncConfig) -> Vec<CloudBackendSummary> {
    config
        .backends
        .iter()
        .map(|backend| CloudBackendSummary {
            id: backend.id.clone(),
            name: backend.name.clone(),
            server_url: backend.server_url.clone(),
            ssh_host: backend.ssh_host.clone(),
            ssh_port: backend.ssh_port,
            remote_port: backend.remote_port,
            deployment_kind: backend.deployment_kind.clone(),
            remote_deploy_dir: backend.remote_deploy_dir.clone(),
            managed: backend.managed,
            active: config.active_backend_id.as_deref() == Some(backend.id.as_str()),
            kind: backend.kind,
            account_email: backend
                .account
                .as_ref()
                .map(|account| account.email.clone())
                .filter(|email| !email.is_empty()),
            account_label: backend.account.as_ref().map(AccountSession::label),
            account_method: backend.account.as_ref().map(|account| account.method),
            account_picture: backend
                .account
                .as_ref()
                .map(|account| account.picture.clone())
                .filter(|picture| !picture.is_empty()),
        })
        .collect()
}

fn backend_name_from_url(server_url: &str) -> String {
    url::Url::parse(server_url)
        .ok()
        .and_then(|url| url.host_str().map(str::to_string))
        .filter(|host| !host.is_empty())
        .unwrap_or_else(|| "Cloud sync".into())
}

fn save_config(path: &Path, config: &CloudSyncConfig) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "invalid cloud sync config path".to_string())?;
    std::fs::create_dir_all(parent)
        .map_err(|error| format!("create cloud sync config directory: {error}"))?;
    use std::io::Write;
    let bytes = serde_json::to_vec_pretty(config)
        .map_err(|error| format!("serialize cloud sync config: {error}"))?;
    let mut file = tempfile::NamedTempFile::new_in(parent)
        .map_err(|error| format!("open cloud sync config: {error}"))?;
    file.write_all(&bytes).and_then(|_| file.as_file().sync_all())
        .map_err(|error| format!("write cloud sync config: {error}"))?;
    file.persist(path).map(|_| ())
        .map_err(|error| format!("install cloud sync config: {error}"))
}

pub fn normalize_server_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('/');
    let parsed =
        url::Url::parse(trimmed).map_err(|error| format!("invalid server URL: {error}"))?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return Err("server URL must be an http(s) origin".into());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("server URL cannot include credentials".into());
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err("server URL cannot include query or fragment".into());
    }
    if parsed.path() != "/" {
        return Err("server URL must be an origin without a path".into());
    }
    Ok(trimmed.into())
}

fn websocket_url(http_url: &str) -> Result<String, String> {
    let mut url =
        url::Url::parse(http_url).map_err(|error| format!("invalid server URL: {error}"))?;
    let scheme = match url.scheme() {
        "http" => "ws",
        "https" => "wss",
        _ => return Err("server URL must use http or https".into()),
    };
    url.set_scheme(scheme)
        .map_err(|_| "could not build WebSocket URL".to_string())?;
    Ok(url.to_string())
}

fn apply_account(status: &mut CloudSyncStatus, account: Option<&AccountSession>) {
    status.account_email = account
        .map(|account| account.email.clone())
        .filter(|email| !email.is_empty());
    status.account_label = account.map(AccountSession::label);
    status.account_name = account.map(|account| account.name.clone()).filter(|name| !name.is_empty());
    status.account_picture = account
        .map(|account| account.picture.clone())
        .filter(|picture| !picture.is_empty());
    status.account_method = account.map(|account| account.method);
}

/// Status shown while connected but not uploading: self-hosted servers wait
/// for a QR pairing, account relays for a phone to open this desktop.
fn idle_state(kind: BackendKind) -> &'static str {
    match kind {
        BackendKind::SelfHosted => "waiting_for_pairing",
        BackendKind::AccountRelay => "standby",
    }
}

/// The machine's name for the account device list. GUI processes on macOS
/// usually lack `HOSTNAME`, so ask the OS.
pub(crate) fn node_os_arch() -> String {
    format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH)
}

pub(crate) fn machine_capabilities() -> Vec<String> {
    let mut capabilities = crate::worker_inventory::worker_capabilities();
    capabilities.push(kode_relay_protocol::FEATURE_DEVICE_SUMMARY.into());
    capabilities.push(kode_relay_protocol::FEATURE_PA_ACTIVITY_SYNC.into());
    capabilities.extend(
        ["git", "docker", "xcodebuild", "cargo", "node"]
            .into_iter()
            .filter(|tool| crate::backend_probe::which(tool).is_some())
            .map(str::to_owned),
    );
    capabilities
}

pub(crate) fn repo_slug(remote: &str) -> Option<String> {
    let path = if remote.contains("://") {
        let url = url::Url::parse(remote).ok()?;
        if !matches!(url.scheme(), "http" | "https" | "ssh" | "git") || url.host().is_none() {
            return None;
        }
        url.path().trim_start_matches('/').to_owned()
    } else {
        let (host, path) = remote.split_once(':')?;
        if host.contains(['/', '\\']) || !host.contains('@') {
            return None;
        }
        path.to_owned()
    };
    let path = path.trim_end_matches('/');
    let path = path.strip_suffix(".git").unwrap_or(path);
    let (owner, repo) = path.split_once('/')?;
    let valid = |part: &str| {
        !matches!(part, "" | "." | "..")
            && part
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
    };
    (valid(owner) && valid(repo)).then(|| path.to_owned())
}

const REPO_SLUGS_CACHE_TTL: Duration = Duration::from_secs(30);

struct RepoSlugsCacheEntry {
    at: std::time::Instant,
    paths: Vec<String>,
    repos: Vec<String>,
}

static REPO_SLUGS_CACHE: std::sync::OnceLock<std::sync::Mutex<Option<RepoSlugsCacheEntry>>> =
    std::sync::OnceLock::new();

pub(crate) async fn registered_repo_slugs(ctx: &Arc<crate::Ctx>) -> Vec<String> {
    let ctx = ctx.clone();
    tokio::task::spawn_blocking(move || repo_slugs_from_workspace_catalog(&ctx))
        .await
        .unwrap_or_default()
}

fn repo_slugs_for_paths(paths: Vec<String>) -> Vec<String> {
    let mut sorted = paths;
    sorted.sort();
    sorted.dedup();
    if sorted.is_empty() {
        return Vec::new();
    }
    let cache = REPO_SLUGS_CACHE.get_or_init(|| std::sync::Mutex::new(None));
    if let Ok(guard) = cache.lock() {
        if let Some(entry) = guard.as_ref() {
            if entry.at.elapsed() < REPO_SLUGS_CACHE_TTL && entry.paths == sorted {
                return entry.repos.clone();
            }
        }
    }
    let mut repos = std::collections::BTreeSet::new();
    for path in &sorted {
        let output = std::process::Command::new("git")
            .current_dir(path)
            .args(["config", "--local", "--get", "remote.origin.url"])
            .output();
        if let Some(slug) = output
            .ok()
            .filter(|out| out.status.success())
            .and_then(|out| repo_slug(String::from_utf8_lossy(&out.stdout).trim()))
        {
            repos.insert(slug);
        }
    }
    let resolved: Vec<String> = repos.into_iter().collect();
    if let Ok(mut guard) = cache.lock() {
        *guard = Some(RepoSlugsCacheEntry {
            at: std::time::Instant::now(),
            paths: sorted,
            repos: resolved.clone(),
        });
    }
    resolved
}

fn repo_slugs_from_workspace_catalog(ctx: &crate::Ctx) -> Vec<String> {
    let hub = ctx.node_hub.lock().upgrade();
    let (_, workspaces) = crate::node_directory::local_workspaces(hub.as_ref());
    let paths = workspaces
        .into_iter()
        .filter_map(|workspace| workspace["path"].as_str().map(str::to_owned))
        .collect();
    repo_slugs_for_paths(paths)
}

pub(crate) fn host_name() -> String {
    if let Ok(name) = std::env::var("KODE_WORKER_NAME") {
        let name = name.trim();
        if !name.is_empty() && name.len() <= 128 && !name.chars().any(char::is_control) {
            return name.to_string();
        }
    }
    #[cfg(unix)]
    {
        let mut buf = [0u8; 256];
        // SAFETY: the buffer is valid for its full length and gethostname
        // NUL-terminates on success.
        let ok = unsafe { libc::gethostname(buf.as_mut_ptr().cast(), buf.len()) } == 0;
        if ok {
            let end = buf.iter().position(|b| *b == 0).unwrap_or(buf.len());
            let name = String::from_utf8_lossy(&buf[..end]);
            let name = name.trim().trim_end_matches(".local");
            if !name.is_empty() {
                return name.to_string();
            }
        }
    }
    desktop_name()
}

fn desktop_name() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .ok()
        .filter(|value| !value.trim().is_empty())
        .map(|value| value.trim().to_string())
        .unwrap_or_else(|| "Kode Desktop".into())
}

fn friendly_network_error(error: reqwest::Error) -> String {
    if error.is_timeout() {
        "cloud sync server timed out".into()
    } else if error.is_connect() {
        "cannot connect to cloud sync server".into()
    } else {
        format!("cloud sync request failed: {error}")
    }
}

async fn response_error(response: reqwest::Response) -> String {
    let status = response.status();
    let detail = response
        .json::<Value>()
        .await
        .ok()
        .and_then(|value| {
            value
                .get("detail")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .unwrap_or_else(|| "request rejected".into());
    format!("cloud sync server returned {status}: {detail}")
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn pa_views_pull_the_active_account_and_persist_inbox_without_a_hub() {
        use kode_relay::{build_router, identity::StaticVerifier, RelayState, RelayTimings};

        let verifier = StaticVerifier::new([
            ("tok-alice".to_string(), "alice".to_string()),
            ("tok-bob".to_string(), "bob".to_string()),
        ]);
        let relay = RelayState::new(verifier, RelayTimings::default())
            .with_state_db(std::path::Path::new(":memory:")).unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, build_router(relay)).await });
        let http = reqwest::Client::new();
        for (token, tone) in [("tok-alice", "Concise"), ("tok-bob", "Detailed")] {
            http.put(format!("{base}/api/v1/pa/profile")).bearer_auth(token)
                .json(&json!({"taste_slots":{"communication_tone":tone}}))
                .send().await.unwrap().error_for_status().unwrap();
        }

        let mut request = format!(
            "{}/api/v1/agent/ws?device_id=second-device",
            base.replacen("http", "ws", 1)
        ).into_client_request().unwrap();
        request.headers_mut().insert("Authorization", HeaderValue::from_static("Bearer tok-alice"));
        let (mut desktop, _) = connect_async(request).await.unwrap();
        desktop.send(Message::Text(json!({
            "type": "hello", "boot_id": "fixture", "sessions": [],
            "capabilities": [kode_relay_protocol::FEATURE_PA_ACTIVITY_SYNC]
        }).to_string())).await.unwrap();
        desktop.send(Message::Text(json!({
            "type": "pa.episode_upsert",
            "episodes": [{
                "id":"activity", "timestamp_ms": now_ms(), "workspace": "/example",
                "source":"session","summary":"Verified a change", "decisions":[],
                "signals":[], "open_loops":[],
                "pointer":{"device_id":"second-device","session_id":"session-1","seq_range":[1,2]}
            }],
            "threads": []
        }).to_string())).await.unwrap();
        desktop.send(Message::Text(json!({"type":"ping"}).to_string())).await.unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            while let Some(Ok(Message::Text(raw))) = desktop.next().await {
                if serde_json::from_str::<Value>(&raw).unwrap()["type"] == "pong" {
                    return;
                }
            }
            panic!("relay disconnected before processing the activity batch");
        }).await.unwrap();

        let dir = tempfile::tempdir().unwrap();
        let config_path = dir.path().join("cloud-sync.json");
        std::fs::write(&config_path, json!({
            "installation_id": "pa-test",
            "active_backend_id": "acct",
            "backends": [{
                "id": "acct", "name": "Account", "server_url": base,
                "kind": "account_relay",
                "account": {
                    "issuer": "https://id.example.com", "user_id": "alice",
                    "access_token": "tok-alice", "refresh_token": "fixture",
                    "expires_at": now_ms() + 3_600_000, "relay": base,
                }
            }]
        }).to_string()).unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "pa-view-fixture".into());
        let manager = CloudSyncManager::isolated_for_test(ctx.clone(), config_path);
        let axum::Json(profile) = crate::messaging::pa_local::profile(axum::Extension(ctx.clone()))
            .await.unwrap();
        assert!(profile.taste_slots.values().all(String::is_empty));
        assert!(profile.episodes.is_empty() && profile.active_threads.is_empty());
        let stored = crate::messaging::pa_local::read_cached_profile(&ctx);
        assert_eq!(stored, profile);


        let input = || axum::Json(serde_json::from_value(json!({
            "text": "Review design", "client_msg_id": "local-1"
        })).unwrap());
        let (code, axum::Json(first)) = crate::messaging::pa_local::message(
            axum::Extension(ctx.clone()), input(),
        ).await.unwrap();
        assert_eq!(code, axum::http::StatusCode::ACCEPTED);
        let (_, axum::Json(replay)) = crate::messaging::pa_local::message(
            axum::Extension(ctx.clone()), input(),
        ).await.unwrap();
        assert_eq!(replay["message_id"], first["message_id"]);
        let axum::Json(receipt) = crate::messaging::pa_local::message_state(
            axum::Extension(ctx), axum::extract::Path(first["message_id"].as_str().unwrap().into()),
        ).await.unwrap();
        assert_eq!(receipt["status"], "queued_offline");
        drop(manager);
        server.abort();
    }

    #[test]
    fn headless_adopts_the_legacy_home_config_only_while_the_shared_one_is_missing() {
        let dir = tempfile::tempdir().unwrap();
        let shared = dir.path().join("Library/kode/cloud-sync.json");
        let legacy = dir.path().join(".kode/cloud-sync.json");
        std::fs::create_dir_all(legacy.parent().unwrap()).unwrap();
        let config = |id: &str| json!({"installation_id": id}).to_string();
        std::fs::write(&legacy, config("legacy")).unwrap();

        assert!(adopt_legacy_headless_config(&shared, &legacy).unwrap(), "the missing shared config is created");
        assert_eq!(load_config(&shared).unwrap().installation_id, "legacy");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&shared).unwrap().permissions().mode() & 0o777, 0o600, "the copy holds tokens");
        }

        // Both present: the desktop's config is left alone.
        std::fs::write(&legacy, config("newer-legacy")).unwrap();
        assert!(!adopt_legacy_headless_config(&shared, &legacy).unwrap());
        assert_eq!(load_config(&shared).unwrap().installation_id, "legacy");

        // Nothing to adopt from: no file is created.
        let fresh = dir.path().join("fresh/cloud-sync.json");
        assert!(!adopt_legacy_headless_config(&fresh, &dir.path().join("missing.json")).unwrap());
        assert!(!fresh.exists());
        std::fs::write(legacy.parent().unwrap().join("cloud-sync.json"), "not json").unwrap();
        let other = dir.path().join("other/cloud-sync.json");
        assert!(!adopt_legacy_headless_config(&other, &legacy).unwrap(), "an unreadable legacy config is not adopted");
        assert!(!other.exists());
    }

    /// Two managers stand in for the GUI and its workbench service: separate
    /// in-memory state over one config file. The mock issuer rotates refresh
    /// tokens and, like the real one, revokes a token presented twice.
    #[tokio::test]
    async fn processes_sharing_a_config_refresh_once() {
        use axum::{routing::post, Json, Router};
        use std::sync::atomic::AtomicUsize;
        let calls = Arc::new(AtomicUsize::new(0));
        let used = Arc::new(Mutex::new(std::collections::HashSet::<String>::new()));
        let app = Router::new().route("/auth/v1/token", post({
            let (calls, used) = (calls.clone(), used.clone());
            move |Json(body): Json<Value>| async move {
                let n = calls.fetch_add(1, Ordering::SeqCst) + 1;
                // Hold the response so a racing caller would overlap.
                tokio::time::sleep(Duration::from_millis(150)).await;
                let token = body["refresh_token"].as_str().unwrap_or_default().to_string();
                if !used.lock().insert(token) {
                    return (axum::http::StatusCode::BAD_REQUEST, Json(json!({"error":"invalid_grant"})));
                }
                (axum::http::StatusCode::OK, Json(json!({"access_token": format!("access-{n}"), "refresh_token": format!("refresh-{n}"), "expires_in": 7200})))
            }
        }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let issuer = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await });

        let dir = tempfile::tempdir().unwrap();
        let config_path = dir.path().join("cloud-sync.json");
        std::fs::write(&config_path, json!({
            "installation_id": "install-race",
            "active_backend_id": "acct",
            "backends": [{
                "id": "acct", "name": "Account", "server_url": "https://relay.example.com",
                "kind": "account_relay",
                "account": {"issuer": issuer, "email": "", "user_id": "alice",
                    "access_token": "expired", "refresh_token": "refresh-0", "expires_at": 1}
            }]
        }).to_string()).unwrap();
        std::env::set_var("KODE_CLOUD_SYNC_CONFIG", &config_path);
        let gui = CloudSyncManager::new(crate::build_test_ctx(kode_core::config::Config::default(), "race-gui".into()));
        let service = CloudSyncManager::new(crate::build_test_ctx(kode_core::config::Config::default(), "race-svc".into()));
        std::env::remove_var("KODE_CLOUD_SYNC_CONFIG");

        let (a, b) = tokio::join!(gui.fresh_session("acct"), service.fresh_session("acct"));
        let (a, b) = (a.unwrap(), b.unwrap());
        assert_eq!(calls.load(Ordering::SeqCst), 1, "only one process may spend the refresh token");
        assert_eq!(a.access_token, "access-1");
        assert_eq!(b.access_token, "access-1");
        let disk = load_config(&config_path).unwrap();
        assert_eq!(disk.backends[0].account.as_ref().unwrap().refresh_token, "refresh-1");
    }

    #[tokio::test]
    async fn worker_session_list_uses_monitor_binding_for_selected_worker() {
        use axum::{routing::get, Json, Router};

        let app = Router::new().route(
            "/api/v1/workers/:worker_id/sessions",
            get(
                |axum::extract::Path(worker_id): axum::extract::Path<String>,
                 headers: axum::http::HeaderMap| async move {
                    let authorized = headers
                        .get(axum::http::header::AUTHORIZATION)
                        .is_some_and(|value| value == "Bearer monitor-token")
                        && headers
                            .get("x-kode-worker-id")
                            .is_some_and(|value| value == worker_id.as_str());
                    let status = if authorized {
                        axum::http::StatusCode::OK
                    } else {
                        axum::http::StatusCode::UNAUTHORIZED
                    };
                    (
                        status,
                        Json(json!({
                            "sessions": [{
                                "id": 42,
                                "title": "sibling session",
                                "backend_key": "tcodex"
                            }]
                        })),
                    )
                },
            ),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await });

        let dir = tempfile::tempdir().unwrap();
        let config_path = dir.path().join("cloud-sync.json");
        std::fs::write(
            &config_path,
            json!({
                "installation_id": "monitor-client",
                "active_backend_id": "local",
                "backends": [{
                    "id": "local",
                    "name": "Local",
                    "server_url": base,
                    "device_id": "self",
                    "device_token": "device-token",
                    "monitor_token": "monitor-token"
                }]
            })
            .to_string(),
        )
        .unwrap();
        let manager = CloudSyncManager::with_config_path(
            crate::build_test_ctx(kode_core::config::Config::default(), "monitor".into()),
            config_path,
        );

        let sessions = manager.worker_sessions("sibling").await.unwrap();
        assert_eq!(sessions["sessions"][0]["title"], "sibling session");
    }

    #[tokio::test]
    async fn bindings_are_listed_and_revoked_with_the_desktop_device_bearer() {
        use axum::{http::StatusCode, routing::get, Json, Router};

        let app = Router::new()
            .route(
                "/api/v1/devices/:device_id/bindings",
                get(
                    |axum::extract::Path(device_id): axum::extract::Path<String>,
                     headers: axum::http::HeaderMap| async move {
                        let authorized = device_id == "self"
                            && headers.get(axum::http::header::AUTHORIZATION)
                                == Some(&axum::http::HeaderValue::from_static("Bearer device-token"));
                        let status = if authorized {
                            StatusCode::OK
                        } else {
                            StatusCode::UNAUTHORIZED
                        };
                        (
                            status,
                            Json(json!({"bindings": [{
                                "binding_id": "bind_phone",
                                "mobile_name": "Phone",
                                "scopes": ["sessions.read"],
                                "kind": "mobile",
                                "created_at": 1,
                                "last_used_at": null,
                                "expires_at": 99,
                                "expired": false
                            }]})),
                        )
                    },
                ),
            )
            .route(
                "/api/v1/devices/:device_id/bindings/:binding_id",
                axum::routing::delete(
                    |axum::extract::Path((device_id, binding_id)): axum::extract::Path<(String, String)>,
                     headers: axum::http::HeaderMap| async move {
                        use axum::response::IntoResponse;
                        let authorized = device_id == "self"
                            && headers.get(axum::http::header::AUTHORIZATION)
                                == Some(&axum::http::HeaderValue::from_static("Bearer device-token"));
                        // As the sync server does: a JSON error for what it
                        // refuses, with the binding named.
                        match (authorized, binding_id.as_str()) {
                            (true, "bind_phone") => StatusCode::NO_CONTENT.into_response(),
                            (true, _) => (
                                StatusCode::NOT_FOUND,
                                Json(json!({"error": "not_found", "detail": format!("binding {binding_id}")})),
                            )
                                .into_response(),
                            _ => StatusCode::UNAUTHORIZED.into_response(),
                        }
                    },
                ),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await });

        let dir = tempfile::tempdir().unwrap();
        let config_path = dir.path().join("cloud-sync.json");
        std::fs::write(
            &config_path,
            json!({
                "installation_id": "binding-client",
                "active_backend_id": "local",
                "backends": [{
                    "id": "local",
                    "name": "Local",
                    "server_url": base,
                    "device_id": "self",
                    "device_token": "device-token"
                }]
            })
            .to_string(),
        )
        .unwrap();
        let manager = CloudSyncManager::with_config_path(
            crate::build_test_ctx(kode_core::config::Config::default(), "bindings".into()),
            config_path,
        );

        let listed = manager.list_bindings().await.unwrap();
        assert_eq!(listed["bindings"][0]["binding_id"], "bind_phone");
        assert_eq!(listed["bindings"][0]["expires_at"], 99);
        manager.revoke_binding("bind_phone").await.unwrap();
        // A binding the server does know about is reported in its own words.
        assert_eq!(
            manager.revoke_binding("bind_missing").await.unwrap_err(),
            "cloud sync server returned 404 Not Found: binding bind_missing"
        );
        // The id is a path segment; it cannot carry one of its own.
        assert_eq!(manager.revoke_binding("../workers").await.unwrap_err(), "invalid binding id");
    }

    #[tokio::test]
    async fn binding_management_names_a_server_that_predates_it() {
        use axum::{http::StatusCode, routing::get, Router};

        let app = Router::new().route(
            "/api/v1/workers",
            get(|| async { StatusCode::OK }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await });

        let dir = tempfile::tempdir().unwrap();
        let config_path = dir.path().join("cloud-sync.json");
        std::fs::write(
            &config_path,
            json!({
                "installation_id": "old-server-client",
                "active_backend_id": "local",
                "backends": [{
                    "id": "local",
                    "name": "Local",
                    "server_url": base,
                    "device_id": "self",
                    "device_token": "device-token"
                }]
            })
            .to_string(),
        )
        .unwrap();
        let manager = CloudSyncManager::with_config_path(
            crate::build_test_ctx(kode_core::config::Config::default(), "old-server".into()),
            config_path,
        );

        let error = manager.list_bindings().await.unwrap_err();
        assert!(error.contains("older than this Desktop build"), "{error}");
        assert!(manager.revoke_binding("bind_phone").await.unwrap_err().contains("older than this Desktop build"));
    }

    #[tokio::test]
    async fn worker_directory_listing_uses_monitor_binding_and_query() {
        use axum::{routing::get, Json, Router};

        let app = Router::new().route(
            "/api/v1/fs/list",
            get(
                |headers: axum::http::HeaderMap,
                 query: axum::extract::Query<std::collections::HashMap<String, String>>| async move {
                    let authorized = headers
                        .get(axum::http::header::AUTHORIZATION)
                        .is_some_and(|value| value == "Bearer monitor-token")
                        && headers
                            .get("x-kode-worker-id")
                            .is_some_and(|value| value == "sibling");
                    let status = if authorized {
                        axum::http::StatusCode::OK
                    } else {
                        axum::http::StatusCode::UNAUTHORIZED
                    };
                    assert_eq!(query["path"], "D:\\work");
                    assert_eq!(query["show_hidden"], "true");
                    (
                        status,
                        Json(json!({
                            "path": "D:\\work",
                            "parent": "D:\\",
                            "entries": [{"name":"repo","path":"D:\\work\\repo","is_dir":true}],
                            "truncated": false
                        })),
                    )
                },
            ),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await });

        let dir = tempfile::tempdir().unwrap();
        let config_path = dir.path().join("cloud-sync.json");
        std::fs::write(
            &config_path,
            json!({
                "installation_id": "monitor-client",
                "active_backend_id": "local",
                "backends": [{
                    "id": "local",
                    "name": "Local",
                    "server_url": base,
                    "device_id": "self",
                    "device_token": "device-token",
                    "monitor_token": "monitor-token"
                }]
            })
            .to_string(),
        )
        .unwrap();
        let manager = CloudSyncManager::with_config_path(
            crate::build_test_ctx(kode_core::config::Config::default(), "monitor".into()),
            config_path,
        );

        let listing = manager
            .worker_directories("sibling", Some("D:\\work"), true)
            .await
            .unwrap();
        assert_eq!(listing["entries"][0]["path"], "D:\\work\\repo");
    }

    #[tokio::test]
    async fn worker_attachment_upload_uses_monitor_binding() {
        use axum::{routing::post, Json, Router};

        let app = Router::new().route(
            "/api/v1/attachments",
            post(
                |headers: axum::http::HeaderMap, Json(body): Json<Value>| async move {
                    assert_eq!(
                        headers
                            .get(axum::http::header::AUTHORIZATION)
                            .and_then(|value| value.to_str().ok()),
                        Some("Bearer monitor-token")
                    );
                    assert_eq!(
                        headers
                            .get("x-kode-worker-id")
                            .and_then(|value| value.to_str().ok()),
                        Some("sibling")
                    );
                    assert_eq!(body["name"], "sample.txt");
                    assert_eq!(body["size"], 5);
                    assert_eq!(body["offset"], 0);
                    assert_eq!(body["data"], "aGVsbG8=");
                    Json(json!({
                        "complete": true,
                        "path": "/worker/tmp/kode-attachments/upload/sample.txt"
                    }))
                },
            ),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await });

        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("sample.txt");
        std::fs::write(&source, b"hello").unwrap();
        let config_path = dir.path().join("cloud-sync.json");
        std::fs::write(
            &config_path,
            json!({
                "installation_id": "monitor-client",
                "active_backend_id": "local",
                "backends": [{
                    "id": "local",
                    "name": "Local",
                    "server_url": base,
                    "device_id": "self",
                    "device_token": "device-token",
                    "monitor_token": "monitor-token"
                }]
            })
            .to_string(),
        )
        .unwrap();
        let manager = CloudSyncManager::with_config_path(
            crate::build_test_ctx(kode_core::config::Config::default(), "monitor".into()),
            config_path,
        );

        let paths = vec![source.to_string_lossy().into_owned()];
        let uploaded = manager.worker_attachments("sibling", &paths).await.unwrap();
        assert_eq!(
            uploaded,
            vec!["/worker/tmp/kode-attachments/upload/sample.txt"]
        );
    }

    /// A provider session saved before relay sessions is exchanged on its
    /// next use, and from then on refreshes at the relay, not the issuer.
    #[tokio::test]
    async fn provider_sessions_move_to_relay_sessions_on_next_use() {
        use axum::{routing::{get, post}, Json, Router};
        use base64::Engine;
        let now = now_ms() / 1000;
        let jwt = |sub: &str, exp: u64| {
            let b64 = |v: Value| base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(v.to_string());
            format!("{}.{}.sig", b64(json!({"alg": "HS256"})), b64(json!({"sub": sub, "exp": exp})))
        };
        let relay_token = jwt("alice", now + 3600);
        let app = Router::new()
            .route("/auth/v1/token", post(|| async {
                (axum::http::StatusCode::BAD_REQUEST, Json(json!({"error": "invalid_grant"})))
            }))
            .route("/api/v1/auth/session", post({
                let relay_token = relay_token.clone();
                move |headers: axum::http::HeaderMap, Json(body): Json<Value>| async move {
                    assert_eq!(headers["x-device-id"], "install-upgrade");
                    assert_eq!(body["provider_token"], "provider-access");
                    Json(json!({"token_issuer": "relay", "access_token": relay_token, "refresh_token": "kr1.a.0",
                        "expires_in": 3600, "sub": "alice", "profile": {"name": "marx"}}))
                }
            }))
            .route("/api/v1/auth/token", post({
                let relay_token = relay_token.clone();
                move |Json(body): Json<Value>| async move {
                    assert_eq!(body["refresh_token"], "kr1.a.0");
                    Json(json!({"token_issuer": "relay", "access_token": relay_token, "refresh_token": "kr1.a.1",
                        "expires_in": 3600, "sub": "alice", "profile": {"name": "marx"}}))
                }
            }))
            .route("/api/v1/account/profile", get(|| async { Json(json!({"profile": {"name": "marx"}})) }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await });

        let dir = tempfile::tempdir().unwrap();
        let config_path = dir.path().join("cloud-sync.json");
        std::fs::write(&config_path, json!({
            "installation_id": "install-upgrade",
            "active_backend_id": "acct",
            "backends": [{
                "id": "acct", "name": "Account", "server_url": base, "kind": "account_relay",
                "account": {"issuer": base, "email": "", "method": "palm", "user_id": "alice",
                    "access_token": "provider-access", "refresh_token": "provider-refresh",
                    "expires_at": (now + 7000) * 1000}
            }]
        }).to_string()).unwrap();
        let manager = CloudSyncManager::with_config_path(
            crate::build_test_ctx(kode_core::config::Config::default(), "upgrade".into()),
            config_path.clone(),
        );
        let session = manager.fresh_session("acct").await.unwrap();
        assert_eq!(session.relay.as_deref(), Some(base.as_str()));
        assert_eq!(session.refresh_token, "kr1.a.0");
        assert_eq!(session.name, "marx");
        let disk = load_config(&config_path).unwrap();
        assert_eq!(disk.backends[0].account.as_ref().unwrap().refresh_token, "kr1.a.0");

        // Near expiry it refreshes at the relay; the issuer would refuse.
        let refreshed = manager.inner.account.refresh(&session, now_ms()).await.unwrap();
        assert_eq!(refreshed.refresh_token, "kr1.a.1");
        assert_eq!(refreshed.relay, session.relay);
    }

    #[test]
    fn registered_repo_slugs_exclude_remote_credentials_and_filesystem_paths() {
        assert_eq!(
            repo_slug("https://token@example.com/org/repo.git").as_deref(),
            Some("org/repo")
        );
        assert_eq!(
            repo_slug("git@example.com:org/repo.git").as_deref(),
            Some("org/repo")
        );
        assert!(repo_slug("file:///Users/example/repo").is_none());
        assert!(repo_slug("git@example.com:/Users/example/repo").is_none());
        assert!(repo_slug("https://example.com/org/repo/token").is_none());
    }

    #[test]
    fn repo_slugs_for_paths_caches_within_ttl() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().to_string_lossy().into_owned();
        let run = |args: &[&str]| {
            let status = std::process::Command::new("git")
                .current_dir(dir.path())
                .args(args)
                .status()
                .unwrap();
            assert!(status.success(), "git {args:?} failed");
        };
        run(&["init", "-q"]);
        run(&["remote", "add", "origin", "https://github.com/org/initial.git"]);

        let first = repo_slugs_for_paths(vec![path.clone()]);
        assert_eq!(first, vec!["org/initial".to_string()]);

        // Mutating the remote within TTL still hits the cached entry for the same path set.
        run(&["remote", "set-url", "origin", "https://github.com/org/updated.git"]);
        let second = repo_slugs_for_paths(vec![path.clone()]);
        assert_eq!(second, vec!["org/initial".to_string()]);

        // Changing the workspace path set invalidates the cached key and re-reads git config.
        let other = tempfile::tempdir().unwrap();
        let third = repo_slugs_for_paths(vec![path, other.path().to_string_lossy().into_owned()]);
        assert_eq!(third, vec!["org/updated".to_string()]);
    }

    #[test]
    fn validates_and_converts_server_urls() {
        assert_eq!(
            normalize_server_url("https://sync.example.com/").unwrap(),
            "https://sync.example.com"
        );
        assert_eq!(
            websocket_url("https://sync.example.com/api/v1/agent/ws").unwrap(),
            "wss://sync.example.com/api/v1/agent/ws"
        );
        assert!(normalize_server_url("file:///tmp/server").is_err());
        assert!(normalize_server_url("https://sync.example.com/api").is_err());
    }

    #[test]
    fn snapshot_ids_come_from_the_exact_payload() {
        let sessions = vec![
            json!({"local_id": 7, "dto": {}}),
            json!({"local_id": 9, "dto": {}}),
            json!({"dto": {}}),
        ];
        assert_eq!(snapshot_session_ids(&sessions), HashSet::from([7, 9]));
    }

    #[test]
    fn shared_runtime_snapshots_dedupe_stable_session_identity_only() {
        let snapshots = vec![
            json!({"local_id": (1u64 << 40) + 17, "dto": {"runtime": "gui", "owner_alive": true, "native_process_id": 10, "session_uuid": "same"}}),
            json!({"local_id": (1u64 << 40) + 24, "dto": {"runtime": "gui", "owner_alive": true, "native_process_id": 10, "session_uuid": "same"}}),
            json!({"local_id": (1u64 << 40) + 25, "dto": {"runtime": "gui", "owner_alive": true, "native_process_id": 10, "session_uuid": null, "title": "same title"}}),
            json!({"local_id": (1u64 << 40) + 26, "dto": {"runtime": "gui", "owner_alive": true, "native_process_id": 10, "session_uuid": null, "title": "same title"}}),
        ];
        let deduped = dedupe_session_snapshots(snapshots);
        assert_eq!(deduped.len(), 3);
        assert_eq!(deduped[0]["local_id"], (1u64 << 40) + 24);
        assert_eq!(deduped[1]["local_id"], (1u64 << 40) + 25);
        assert_eq!(deduped[2]["local_id"], (1u64 << 40) + 26);
    }

    #[tokio::test]
    async fn cloud_excludes_dead_gui_owners_but_keeps_offline_dsh_history() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        let path = dir.path().join("runtime.sqlite");
        ctx.runtimes.open(&path).unwrap();
        let gui = serde_json::from_value(json!({
            "runtime": "gui", "boot_id": "test",
            "sessions": [
                {
                    "session_id": "history",
                    "dto": {"status": "idle", "native_process_id": i32::MAX},
                    "events": [{"key": "1", "kind": "message", "payload": {"text": "retained"}}]
                },
                {
                    "session_id": "missing-owner",
                    "dto": {"status": "idle"},
                    "events": [{"key": "2", "kind": "message", "payload": {"text": "stale"}}]
                }
            ]
        })).unwrap();
        ctx.runtimes.publish(&ctx, gui).unwrap();
        let dsh = serde_json::from_value(json!({
            "runtime": "dsh", "boot_id": "test",
            "sessions": [{
                "session_id": "history",
                "dto": {"status": "idle", "native_process_id": 0},
                "events": [{"key": "1", "kind": "message", "payload": {"text": "retained"}}]
            }]
        })).unwrap();
        ctx.runtimes.publish(&ctx, dsh).unwrap();
        let db = rusqlite::Connection::open(path).unwrap();
        db.execute("UPDATE runtime_hosts SET seen=0", []).unwrap();
        let snapshots = session_snapshots(&ctx);
        assert_eq!(snapshots.len(), 1);
        assert_eq!(snapshots[0]["dto"]["runtime"], "dsh");
        assert_eq!(snapshots[0]["dto"]["runtime_online"], false);
        let saved = ctx.runtimes.snapshots();
        assert_eq!(saved.len(), 3);
        for session in saved {
            assert_eq!(ctx.runtimes.history(session["local_id"].as_u64().unwrap(), 0, 10).unwrap().len(), 1);
        }
    }

    #[tokio::test]
    async fn snapshots_include_structured_acp_sessions_without_a_pty() {
        let ctx = crate::build_test_ctx(kode_core::config::Config::default(), "test".into());
        ctx.sessions.lock().insert(
            7,
            kode_core::session::Session::structured(
                7,
                "codebuddy",
                "codebuddy",
                std::path::Path::new("/tmp"),
                "acp-session".into(),
                "claude-sonnet-5".into(),
            ),
        );
        let snapshots = session_snapshots(&ctx);
        assert_eq!(snapshots.len(), 1);
        assert_eq!(snapshots[0]["local_id"], 7);
        assert_eq!(snapshots[0]["dto"]["backend_key"], "codebuddy");
        assert_eq!(snapshots[0]["dto"]["transport_kind"], "acp");
    }

    #[test]
    fn migrates_legacy_single_backend_without_losing_credentials() {
        let mut config = CloudSyncConfig {
            installation_id: "install-1".into(),
            active_backend_id: None,
            backends: Vec::new(),
            server_url: Some("https://sync.example.com".into()),
            device_id: Some("device-1".into()),
            device_token: Some("secret-token".into()),
            command_receipts: VecDeque::from([CommandReceipt {
                id: "command-1".into(),
                status: "executed".into(),
            }]),
        };

        migrate_legacy_backend(&mut config);

        let backend = config.active_backend().expect("migrated backend");
        assert_eq!(backend.server_url, "https://sync.example.com");
        assert_eq!(backend.device_id.as_deref(), Some("device-1"));
        assert_eq!(backend.device_token.as_deref(), Some("secret-token"));
        assert_eq!(backend.command_receipts.len(), 1);
    }

    /// The real desktop agent against the real relay: account token auth,
    /// device listing, and the viewer gate turning uploads on and off.
    #[tokio::test]
    async fn desktop_agent_streams_to_the_account_relay_only_while_viewed() {
        use kode_relay::{build_router, identity::StaticVerifier, RelayState, RelayTimings};

        let verifier = StaticVerifier::new([("tok-alice".to_string(), "alice".to_string())]);
        let relay = RelayState::new(
            verifier,
            RelayTimings {
                viewer_lease: Duration::from_millis(500),
                sweep_interval: Duration::from_millis(50),
                ..RelayTimings::default()
            },
        );
        relay.spawn_sweeper();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let router = build_router(relay);
        tokio::spawn(async move { axum::serve(listener, router).await });

        let dir = tempfile::tempdir().unwrap();
        let config_path = dir.path().join("cloud-sync.json");
        std::fs::write(
            &config_path,
            json!({
                "installation_id": "install-e2e",
                "active_backend_id": "acct",
                "backends": [{
                    "id": "acct", "name": "Account", "server_url": base,
                    "kind": "account_relay",
                    "account": {
                        "issuer": "https://id.example.com", "email": "a@example.com",
                        "user_id": "alice", "access_token": "tok-alice",
                        "refresh_token": "r", "expires_at": now_ms() + 3_600_000
                    }
                }]
            })
            .to_string(),
        )
        .unwrap();
        std::env::set_var("KODE_CLOUD_SYNC_CONFIG", &config_path);
        let ctx = crate::build_test_ctx(kode_core::config::Config::default(), "relay-e2e".into());
        let manager = CloudSyncManager::new(ctx);
        std::env::remove_var("KODE_CLOUD_SYNC_CONFIG");
        manager.start_saved();

        let wait_for = |state: &'static str| {
            let manager = manager.clone();
            async move {
                for _ in 0..100 {
                    if manager.status().state == state {
                        return;
                    }
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
                panic!("desktop never reached {state}: {:?}", manager.status());
            }
        };
        wait_for("standby").await;
        assert_eq!(manager.status().account_email.as_deref(), Some("a@example.com"));

        let http = reqwest::Client::new();
        let devices: Value = http
            .get(format!("{base}/api/v1/account/devices"))
            .bearer_auth("tok-alice")
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(devices["devices"][0]["device_id"], "install-e2e");
        assert_eq!(devices["devices"][0]["online"], true);

        let sessions = http
            .get(format!("{base}/api/v1/sessions"))
            .bearer_auth("tok-alice")
            .header("X-Kode-Device", "install-e2e")
            .send()
            .await
            .unwrap();
        assert_eq!(sessions.status(), 200);
        wait_for("syncing").await;
        wait_for("standby").await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn pa_chat_uses_a_routable_session_across_the_real_bridge_and_relay() {
        use kode_relay::{build_router, identity::StaticVerifier, RelayState, RelayTimings};
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let cli = dir.path().join("pa-cli");
        std::fs::write(&cli, r#"#!/bin/sh
output="$(dirname "$0")/turns"
printf '%s\n' "$@" >> "$output"
while IFS= read -r line; do printf '%s\n' "$line" >> "$output"; done
"#).unwrap();
        std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o755)).unwrap();
        let mut config = kode_core::config::Config::default();
        let mut backend = config.backends.remove("codex").unwrap();
        backend.command = cli.to_string_lossy().into_owned();
        backend.args.clear();
        backend.default_model = Some("pa-default".into());
        backend.permission_mode_flag = None;
        config.backends.clear();
        config.backends.insert("pa-fixture".into(), backend);
        let ctx = crate::build_test_ctx(config, "pa-relay-test".into());
        let previous_vault = std::env::var_os("KODE_MEMORY_ROOT");
        std::env::set_var("KODE_MEMORY_ROOT", dir.path().join("memory"));
        let memory = ctx.effective_memory().unwrap();
        if let Some(previous_vault) = previous_vault {
            std::env::set_var("KODE_MEMORY_ROOT", previous_vault);
        } else {
            std::env::remove_var("KODE_MEMORY_ROOT");
        }
        let hub = crate::messaging::Hub::open(
            crate::messaging::Config {
                node_id: "pa-desktop".into(),
                database: dir.path().join("bridge.sqlite"),
                peers: vec![],
            },
            &ctx,
        ).unwrap();

        let pa_dir = dir.path().join("pa");
        std::fs::create_dir_all(&pa_dir).unwrap();
        std::fs::write(pa_dir.join("pa.json"), json!({
            "name": "智姬", "avatar": "gallery/Kode娘", "version": 9,
            "reflection_enabled": true, "reflection_cron": "0 23 * * *"
        }).to_string()).unwrap();
        hub.start();
        let relay = RelayState::new(
            StaticVerifier::new([("pa-token".into(), "pa-user".into())]),
            RelayTimings::default(),
        ).with_state_db(dir.path().join("relay.sqlite")).unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, build_router(relay)).await });

        let config_path = dir.path().join("cloud-sync.json");
        std::fs::write(&config_path, json!({
            "installation_id": "pa-desktop",
            "active_backend_id": "pa-relay",
            "backends": [{
                "id": "pa-relay", "name": "PA relay", "server_url": base, "kind": "account_relay",
                "account": {
                    "issuer": "https://id.example.com", "user_id": "pa-user",
                    "access_token": "pa-token", "refresh_token": "r",
                    "expires_at": now_ms() + 3_600_000
                }
            }]
        }).to_string()).unwrap();
        let manager = CloudSyncManager::with_config_path(ctx.clone(), config_path);
        manager.start_saved();
        let http = reqwest::Client::new();
        let state_url = format!("{base}/api/v1/pa/state");
        let read_state = || async {
            http.get(&state_url).bearer_auth("pa-token").send().await.unwrap()
                .error_for_status().unwrap().json::<Value>().await.unwrap()
        };
        tokio::time::timeout(Duration::from_secs(10), async {
            while read_state().await["pa_state"]["primary_device_id"] != "pa-desktop" {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        }).await.unwrap();

        // Exercise the same primary-routed config and account mirror as mobile.
        let identity: Value = http.get(format!("{base}/api/v1/pa/config"))
            .bearer_auth("pa-token").send().await.unwrap().error_for_status().unwrap()
            .json().await.unwrap();
        assert_eq!(identity["name"], "智姬");
        assert_eq!(identity["avatar"], "gallery/Kode娘");
        assert_eq!(identity["background_display"], "still");
        for key in ["avatar_image", "background_image"] {
            assert_eq!(identity[key]["mime"], "image/webp");
        }
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let state = read_state().await;
                if state["name"] == identity["name"] {
                    for key in ["name", "avatar", "avatar_image", "background_display", "background_image"] {
                        assert_eq!(state["pa_state"][key], identity[key], "{key}");
                    }
                    break;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        }).await.expect("relay did not mirror the desktop PA identity");

        let put_runtime = |config: Value| {
            let request = http.put(format!("{base}/api/v1/pa/runtime")).bearer_auth("pa-token")
                .json(&config);
            async move { request.send().await.unwrap().error_for_status().unwrap().json::<Value>().await.unwrap() }
        };
        let initial = put_runtime(json!({"backend_key": "pa-fixture", "model": "pa-initial"})).await;
        assert_eq!(initial["rotated"], false);
        assert!(initial["session_id"].is_null());
        assert_eq!(read_state().await["pa_state"]["backend_key"], "pa-fixture");
        assert_eq!(read_state().await["pa_state"]["model"], "pa-initial");

        let send = |client_msg_id, text| {
            let request = http.post(format!("{base}/api/v1/pa/messages")).bearer_auth("pa-token")
                .json(&json!({"client_msg_id": client_msg_id, "text": text}));
            async move { request.send().await.unwrap().error_for_status().unwrap().json::<Value>().await.unwrap() }
        };
        let first = send("first", "first PA turn").await;
        let id = first["session_id"].as_str().unwrap_or_else(||panic!("first ACK missing Relay session ID: {first}"));
        http.put(format!("{base}/api/v1/pa/profile"))
            .bearer_auth("pa-token")
            .json(&json!({
                "expected_version": 0,
                "private_scopes": [{"scope_kind":"session","scope_id":"fixture-private","pa_private":true}],
            }))
            .send().await.unwrap().error_for_status().unwrap();
        let second = send("second", "second PA turn").await;
        assert_eq!(second["session_id"], id);
        let third = send("third", "third PA turn").await;
        assert_eq!(third["session_id"], id);
        assert_eq!(read_state().await["pa_state"]["active_session_cursor"], id);
        let session: Value = http.get(format!("{base}/api/v1/sessions/{id}"))
            .header("X-Kode-Device", "pa-desktop").bearer_auth("pa-token").send().await.unwrap()
            .error_for_status().unwrap().json().await.unwrap();
        assert_eq!(session["title"], "智姬");
        assert_eq!(session["model"], "pa-initial");
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let turns = std::fs::read_to_string(dir.path().join("turns")).unwrap_or_default();
                if turns.contains("first PA turn") && turns.contains("second PA turn")
                    && turns.contains("third PA turn")
                {
                    assert_eq!(turns.matches("<pa-profile-delta version=").count(), 1);
                    break;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        }).await.unwrap();
        let cached = crate::messaging::pa_local::read_cached_profile(&ctx);
        assert!(cached.private_scopes.iter().any(|s|s.scope_id=="fixture-private"));
        let local_id = crate::messaging::pa_local::active_session_id(&ctx).unwrap().parse().unwrap();
        assert_eq!(ctx.sessions.lock().len(), 1);

        let mut request = format!(
            "ws://{}/ws?device_id=pa-desktop",
            base.strip_prefix("http://").unwrap()
        ).into_client_request().unwrap();
        request.headers_mut().insert("Authorization", HeaderValue::from_static("Bearer pa-token"));
        let (mut stream, _) = connect_async(request).await.unwrap();
        let hello: Value = serde_json::from_str(stream.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(hello["type"], "connection.hello");
        ctx.bus.emit(crate::EventEnvelope::new(local_id, "message", json!({
            "role": "assistant", "text": "PA streaming fixture"
        })));
        tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(frame) = stream.next().await {
                if let Message::Text(text) = frame.unwrap() {
                    let event: Value = serde_json::from_str(&text).unwrap();
                    if event["payload"]["text"] == "PA streaming fixture" {
                        assert_eq!(event["session_id"].as_u64().unwrap().to_string(), id);
                        return;
                    }
                }
            }
            panic!("stream ended before the PA reply");
        }).await.unwrap();

        use crate::messaging::{bots, model::RegisterRequest};
        let peer_ctx = crate::build_test_ctx(Default::default(), "peer-admin".into());
        let peer = crate::messaging::Hub::open(crate::messaging::Config {
            node_id: "pa-peer".into(), database: dir.path().join("peer.sqlite"), peers: vec![],
        }, &peer_ctx).unwrap();
        let worker = peer.store.register(RegisterRequest {
            session_id: "worker".into(), title: "Verifier".into(), runtime: "dsh".into(), owner_token: None,
        }).unwrap();
        let bot = serde_json::from_value(json!({
            "name":"Verifier","backend_key":"codex","tagline":"Checks evidence",
            "main_session":{"runtime":"dsh","session_id":"worker"}
        })).unwrap();
        bots::change(&peer, bots::Change::SetRoot {
            root: Some(dir.path().join("peer-bots").to_string_lossy().into_owned()),
        }).unwrap();
        let roster = bots::change(&peer, bots::Change::Upsert { bot }).unwrap();
        let verifier = roster.bots.iter().find(|bot| bot.name == "Verifier").unwrap();
        peer_ctx.runtimes.publish(&peer_ctx, serde_json::from_value(json!({
            "runtime":"dsh","boot_id":"pa-peer-test",
            "sessions":[{"session_id":"worker","dto":{
                "title":"Verifier","backend_key":"codex","status":"idle",
                "bot_id":verifier.id,"bot_kind":"main"
            }}]
        })).unwrap()).unwrap();
        peer.start();
        let peer_config = dir.path().join("peer-cloud.json");
        std::fs::write(&peer_config, json!({
            "installation_id":"pa-a-other-device","active_backend_id":"pa-relay",
            "backends":[{"id":"pa-relay","name":"PA relay","server_url":base,"kind":"account_relay",
                "account":{"issuer":"https://id.example.com","user_id":"pa-user",
                    "access_token":"pa-token","refresh_token":"r","expires_at":now_ms()+3_600_000}}]
        }).to_string()).unwrap();
        let peer_manager = CloudSyncManager::with_config_path(peer_ctx.clone(), peer_config);
        peer_manager.start_saved();
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let state = read_state().await;
                if state["devices"].as_array().unwrap().iter().any(|device| {
                    device["device_id"] == "pa-a-other-device" && device["partners"][0]["main_session_id"] == "worker"
                }) && hub.cloud_routes().iter().any(|route| route.node_id == "pa-peer" && route.online) {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        }).await.unwrap();
        let bridge_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let bridge_base = format!("http://{}", bridge_listener.local_addr().unwrap());
        let app = crate::build_router_with_pairings(
            ctx.clone(), crate::direct_pairing::DirectPairings::default(), hub.router(),
        );
        let bridge_server = tokio::spawn(async move { axum::serve(bridge_listener, app).await });
        let auth: Value = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let response = http.post(format!("{bridge_base}/api/v1/messaging/native/resolve"))
                    .bearer_auth("pa-relay-test")
                    .json(&json!({"native_id":local_id,"process_id":std::process::id()}))
                    .send().await.unwrap();
                if response.status().is_success() {
                    break response.json().await.unwrap();
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        }).await.unwrap();
        CloudSyncManager::claim_pa_primary(&peer_ctx);
        let peer_state = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let state = read_state().await;
                if state["pa_state"]["primary_device_id"] == "pa-a-other-device" {
                    break state;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        }).await.unwrap();
        assert!(peer_state["pa_state"]["active_session_cursor"].is_null());
        let state: Value = http.get(format!("{bridge_base}/api/v1/pa/state"))
            .bearer_auth("pa-relay-test").send().await.unwrap()
            .error_for_status().unwrap().json().await.unwrap();
        assert_eq!(state["pa_state"]["active_session_cursor"], local_id.to_string());
        assert!(state["devices"].as_array().unwrap().iter()
            .any(|device| device["device_id"] == "pa-a-other-device"));
        http.post(format!("{bridge_base}/api/v1/pa/messages")).bearer_auth("pa-relay-test")
            .json(&json!({"text":"Continue on this desktop","client_msg_id":"local-takeover"}))
            .send().await.unwrap().error_for_status().unwrap();
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let state = read_state().await;
                if state["pa_state"]["primary_device_id"] == "pa-desktop" {
                    assert_eq!(state["pa_state"]["active_session_cursor"], id);
                    assert!(state["pa_state"]["pa_epoch"].as_u64() > peer_state["pa_state"]["pa_epoch"].as_u64());
                    break;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        }).await.unwrap();
        let pa_token = auth["token"].as_str().unwrap();
        let tool = |name, args| {
            http.post(format!("{bridge_base}/api/v1/messaging/session-tools/call"))
                .bearer_auth(pa_token).json(&json!({"name":name,"arguments":args})).send()
        };
        let response = tool("pa_partner_dispatch", json!({
            "partner":"Verifier","mode":"ask","message":"Check evidence","idempotency_key":"pa-check"
        })).await.unwrap();
        let status = response.status();
        let request: Value = response.json().await.unwrap();
        assert!(status.is_success(), "{request}");
        let request_id = request["id"].as_str().unwrap();
        tokio::time::timeout(Duration::from_secs(10), async {
            while peer.store.get(request_id).unwrap().is_none() {
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        }).await.unwrap();
        let find_contact = |state: Value| state["devices"].as_array().unwrap().iter()
            .flat_map(|device| device["active_contacts"].as_array().into_iter().flatten())
            .find(|contact| contact["dispatch_id"] == request_id).cloned();
        let contact = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                if let Some(contact) = find_contact(read_state().await) {
                    if contact["target_session_id"].is_string() { break contact; }
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        }).await.unwrap();
        assert_eq!(contact["bot_name"], "Verifier");
        assert_eq!(contact["device_id"], "pa-a-other-device");
        let target_id = contact["target_session_id"].as_str().unwrap();
        let target: Value = http.get(format!("{base}/api/v1/sessions/{target_id}"))
            .header("X-Kode-Device", "pa-a-other-device").bearer_auth("pa-token").send().await.unwrap()
            .error_for_status().unwrap().json().await.unwrap();
        assert_eq!(target["title"], "Verifier");

        let peer_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let peer_base = format!("http://{}", peer_listener.local_addr().unwrap());
        let peer_app = peer.router();
        let peer_server = tokio::spawn(async move { axum::serve(peer_listener, peer_app).await });
        http.post(format!("{peer_base}/api/v1/messaging/messages"))
            .bearer_auth(&worker.owner_token)
            .json(&json!({"target":request["source"],"content":"Verified PA fixture evidence",
                "idempotency_key":"pa-check-reply","in_reply_to":request_id}))
            .send().await.unwrap().error_for_status().unwrap();
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let turns = std::fs::read_to_string(dir.path().join("turns")).unwrap_or_default();
                if turns.contains("Verified PA fixture evidence") { break; }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        }).await.unwrap();

        let history: Value = http.get(format!("{base}/api/v1/sessions/{id}/history"))
            .header("X-Kode-Device", "pa-desktop").bearer_auth("pa-token").send().await.unwrap()
            .error_for_status().unwrap().json().await.unwrap();
        assert!(history["events"].as_array().unwrap().iter().any(|event| {
            event["payload"]["text"].as_str().is_some_and(|text| text.contains("Verified PA fixture evidence"))
        }), "{history}");

        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                if find_contact(read_state().await).is_some_and(|contact| contact["status"] == "replied") {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        }).await.unwrap();

        bots::change(&hub, bots::Change::SetRoot {
            root: Some(dir.path().join("pa-bots").to_string_lossy().into_owned()),
        }).unwrap();
        let proposal: Value = tool("pa_team_propose", json!({
            "evolution_action":"create_partner","title":"Add reviewer","evidence":"Reviews need ownership",
            "idempotency_key":"new-reviewer","name":"Reviewer","backend_key":"codex",
            "gap_reason":"No reviewer","system_prompt":"Check verification evidence."
        })).await.unwrap().error_for_status().unwrap().json().await.unwrap();
        let proposal_id = proposal["task_id"].as_str().unwrap();
        let pending: Value = http.get(format!("{base}/api/v1/pa/proposals"))
            .bearer_auth("pa-token").send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
        assert!(pending["proposals"].as_array().unwrap().iter().any(|row| row["id"] == proposal_id));
        http.post(format!("{base}/api/v1/pa/proposals/{proposal_id}/review"))
            .bearer_auth("pa-token").json(&json!({"action":"approve_once"}))
            .send().await.unwrap().error_for_status().unwrap();
        let (_, roster) = bots::roster(&hub).unwrap();
        let reviewer = roster.bots.iter().find(|bot| bot.name == "Reviewer").unwrap();
        let rule = "Capture the verification command and its exit status in every review.";
        let proposal: Value = tool("pa_team_propose", json!({
            "evolution_action":"evolve_partner_memory","title":"Keep review evidence",
            "evidence":"Exit status was missing from the handoff","idempotency_key":"review-rule",
            "bot_id":reviewer.id,"rule":rule
        })).await.unwrap().error_for_status().unwrap().json().await.unwrap();
        let proposal_id = proposal["task_id"].as_str().unwrap();
        let response = http.post(format!("{bridge_base}/api/v1/pa/proposals/{proposal_id}/review"))
            .bearer_auth("pa-relay-test").json(&json!({"action":"approve_once"}))
            .send().await.unwrap();
        let status = response.status();
        assert!(status.is_success(), "{}", response.text().await.unwrap());
        let reviewed: Value = http.get(format!("{base}/api/v1/pa/proposals?status=all"))
            .bearer_auth("pa-token").send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
        assert!(reviewed["proposals"].as_array().unwrap().iter()
            .any(|row| row["id"] == proposal_id && row["status"] == "done"));
        assert!(std::fs::read_to_string(reviewer.workspace(&roster.root()).join("MEMORY.md"))
            .unwrap().contains(rule));
        assert_eq!(memory.store.lock().await.fact_counts_in_scope(&reviewer.memory_scope()).unwrap().0, 1);
        for (url, token) in [(&bridge_base, "pa-relay-test"), (&base, "pa-token")] {
            let revisions: Value = http.get(format!("{url}/api/v1/pa/revisions"))
                .bearer_auth(token).send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
            assert!(revisions["revisions"].as_array().unwrap().iter()
                .any(|row| row["revision_id"] == proposal_id && row["lifecycle"] == "trial"));
        }
        http.post(format!("{bridge_base}/api/v1/pa/revisions/{proposal_id}/revert"))
            .bearer_auth("pa-relay-test").send().await.unwrap().error_for_status().unwrap();
        let revisions: Value = http.get(format!("{base}/api/v1/pa/revisions"))
            .bearer_auth("pa-token").send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
        assert!(revisions["revisions"].as_array().unwrap().iter()
            .any(|row| row["revision_id"] == proposal_id && row["lifecycle"] == "reverted"));


        for (url,token) in [(&bridge_base,"pa-relay-test"),(&base,"pa-token")] {
            let health:Value=http.get(format!("{url}/api/v1/healthz")).bearer_auth(token).send().await.unwrap().json().await.unwrap();
            for cap in [kode_relay_protocol::FEATURE_PA_GIT,kode_relay_protocol::FEATURE_PA_CONFIG,kode_relay_protocol::FEATURE_PA_REFLECTIONS] {
                assert!(health["capabilities"].as_array().unwrap().contains(&json!(cap)));
            }
        }
        for (path, body, field) in [
            (
                "config",
                json!({"auto_drive_level":"observe_only"}),
                "auto_drive_level",
            ),

        ] {
            let updated: Value = http
                .put(format!("{base}/api/v1/pa/{path}"))
                .bearer_auth("pa-token")
                .json(&body)
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap()
                .json()
                .await
                .unwrap();
            assert_eq!(updated[field], body[field]);
            let local: Value = http
                .get(format!("{bridge_base}/api/v1/pa/{path}"))
                .bearer_auth("pa-relay-test")
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap()
                .json()
                .await
                .unwrap();
            assert_eq!(local, updated);
            let conflict = http
                .put(format!("{base}/api/v1/pa/{path}"))
                .bearer_auth("pa-token")
                .json(&if path.starts_with("files/"){json!({"expected_version":0,"content":"stale"})}else{json!({"expected_version":0})})
                .send()
                .await
                .unwrap();
            assert_eq!(conflict.status(), 409);
        }
        use sha2::Digest as _;
        let blocked=http.put(format!("{base}/api/v1/pa/files/SOP.md")).bearer_auth("pa-token")
            .json(&json!({"content":"mobile rule","expected_version":1})).send().await.unwrap();
        assert_eq!(blocked.status(),403);
        crate::messaging::pa_home::seed_reviewed_sop(&hub,"mobile rule").unwrap();
        let content = "newer mobile edit";
        crate::messaging::pa_home::sync(&ctx, &hub).await;
        let remote = json!({"files/SOP.md":{"base_version":2,"version":42,"content":content,
            "sha256":format!("{:x}",sha2::Sha256::digest(content.as_bytes()))}});
        http.post(format!("{base}/api/v1/pa/document-sync"))
            .bearer_auth("pa-token")
            .json(&remote)
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap();
        crate::messaging::pa_home::sync(&ctx, &hub).await;
        let doc: Value = http
            .get(format!("{bridge_base}/api/v1/pa/files/SOP.md"))
            .bearer_auth("pa-relay-test")
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(doc["version"], 42);
        assert_eq!(doc["content"], content);
        // An offline local edit and a different remote edit share the same baseline.
        let view: Value = http.get(format!("{bridge_base}/api/v1/pa/config"))
            .bearer_auth("pa-relay-test").send().await.unwrap().json().await.unwrap();
        let home = std::path::Path::new(view["home_dir"].as_str().unwrap());
        crate::messaging::pa_home::seed_reviewed_sop(&hub,"local only").unwrap();
        let clear = json!({"files/SOP.md":{"base_version":42,"version":43,"content":"",
            "sha256":format!("{:x}",sha2::Sha256::digest(b""))}});
        http.post(format!("{base}/api/v1/pa/document-sync")).bearer_auth("pa-token")
            .json(&clear).send().await.unwrap().error_for_status().unwrap();
        crate::messaging::pa_home::sync(&ctx, &hub).await;
        assert_eq!(std::fs::read_to_string(home.join("SOP.md")).unwrap(), "local only");
        assert!(std::fs::read_dir(home).unwrap().flatten().any(|file| {
            file.file_name().to_string_lossy().starts_with(".conflict-") &&
                serde_json::from_slice::<Value>(&std::fs::read(file.path()).unwrap()).unwrap()["remote"]["content"] == ""
        }));
        let report: Value = http
            .post(format!("{base}/api/v1/pa/reflections/run"))
            .bearer_auth("pa-token")
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        let day = report["date"].as_str().unwrap();
        for path in ["reflections".to_string(), format!("reflections/{day}")] {
            http.get(format!("{base}/api/v1/pa/{path}"))
                .bearer_auth("pa-token")
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap();
        }
        let axum::Json(profile) = crate::messaging::pa_local::update_profile(
            axum::extract::Extension(ctx.clone()),
            axum::Json(serde_json::from_value(json!({
                "private_scopes": [{"scope_kind": "session", "scope_id": "prior-session", "pa_private": true}]
            })).unwrap()),
        ).await.unwrap();

        ctx.runtimes.open(&dir.path().join("runtime.sqlite")).unwrap();
        let publish = |ctx: &crate::Ctx, sessions: Value| {
            ctx.runtimes.publish(ctx, serde_json::from_value(json!({
                "runtime": "dsh", "boot_id": "pa-fixture", "sessions": sessions,
            })).unwrap()).unwrap()
        };
        publish(&ctx, json!([]));
        let runtime_host = tokio::spawn({
            let ctx = ctx.clone();
            async move {
                let mut draft = json!({
                    "session_id": "pa-runtime-session", "events": [],
                    "dto": {"status": "exited", "backend_key": "builtin-antigravity", "title": "PA", "session_uuid": "pa-runtime-session"}
                });
                loop {
                    let commands = ctx.runtimes.claim_wait("dsh", "pa-fixture", Duration::from_secs(2)).await.unwrap();
                    for command in commands["commands"].as_array().unwrap() {
                        let value = match command["kind"].as_str().unwrap() {
                            "backends" => json!({"backends": [{"key": "dsh:builtin-antigravity"}]}),
                            "create_session" => {
                                assert_eq!(command["payload"]["permission_mode"], crate::messaging::pa_local::PA_SESSION_PERMISSION_MODE);
                                let prompt = command["payload"]["system_prompt"].as_str().unwrap();
                                assert!(prompt.contains("pa_decision_act") && !prompt.contains("品位卡") && prompt.contains("DoD") && prompt.contains("伙伴花名册"));
                                assert!(prompt.chars().count() <= 6000);
                                draft["dto"]["model"] = command["payload"]["model"].clone();
                                let published = publish(&ctx, json!([draft]));
                                json!({"id": published["sessions"][0]["id"], "runtime_session_id": "pa-runtime-session"})
                            }
                            "model" => {
                                draft["dto"]["model"] = command["payload"]["model"].clone();
                                publish(&ctx, json!([draft]));
                                json!({"accepted": true})
                            }
                            kind => panic!("unexpected runtime command {kind}"),
                        };
                        ctx.runtimes.settle("dsh", "pa-fixture", command["id"].as_str().unwrap(),
                            json!({"value": value})).unwrap();
                    }
                }
            }
        });
        let rotated = put_runtime(json!({"backend_key": "dsh:builtin-antigravity", "model": "runtime-model"})).await;
        assert_eq!(rotated["rotated"], true);
        let rotated_id = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let state = read_state().await;
                if let Some(cursor) = state["pa_state"]["active_session_cursor"].as_str().filter(|cursor| *cursor != id) {
                    break cursor.to_owned();
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        }).await;
        let rotated_id = match rotated_id {
            Ok(id) => id,
            Err(_) => {
                let (local, config, revision) = crate::messaging::pa_local::runtime_snapshot(&ctx);
                let id = local.as_deref().and_then(|id| id.parse().ok()).unwrap_or_default();
                panic!("PA rotation did not reach Relay. Local {local:?} {config:?} {revision:?}, runtime {:?}, history {:?}, Relay {}, host stopped {}",
                    ctx.runtimes.snapshot(id), ctx.runtimes.history(id, 0, 1),
                    read_state().await, runtime_host.is_finished());
            }
        };
        assert_eq!(read_state().await["pa_state"]["backend_key"], "dsh:builtin-antigravity");

        let switched = put_runtime(json!({"backend_key": "dsh:builtin-antigravity", "model": "another-model"})).await;
        assert_eq!(switched["rotated"], false);
        assert_eq!(switched["session_id"], rotated_id);
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let id = crate::messaging::pa_local::active_session_id(&ctx).unwrap().parse().unwrap();
                if ctx.runtimes.snapshot(id).is_some_and(|dto| dto["model"] == "another-model") {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        }).await.unwrap();
        assert_eq!(read_state().await["pa_state"]["model"], "another-model");
        let axum::Json(after) = crate::messaging::pa_local::profile(axum::extract::Extension(ctx.clone())).await.unwrap();
        assert_eq!(after.private_scopes, profile.private_scopes);
        let from_message: Value = http.post(format!("{base}/api/v1/pa/messages"))
            .bearer_auth("pa-token")
            .json(&json!({
                "client_msg_id": "rotation-turn", "text": "rotate and send",
                "backend_key": "pa-fixture", "model": "post-model",
            }))
            .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
        let from_message_id = from_message["session_id"].as_str().unwrap();
        assert_ne!(rotated_id, from_message_id);
        let post_state = read_state().await;
        assert_eq!(post_state["pa_state"]["active_session_cursor"], from_message_id);
        assert_eq!(post_state["pa_state"]["backend_key"], "pa-fixture");
        assert_eq!(post_state["pa_state"]["model"], "post-model");
        let new_local_id = crate::messaging::pa_local::active_session_id(&ctx).unwrap().parse().unwrap();
        ctx.bus.emit(crate::EventEnvelope::new(new_local_id, "message", json!({
            "role":"assistant","text":"Implemented the change. Tests passed."
        })));
        let thread: Value = http.post(format!("{base}/api/v1/pa/threads/rotate"))
            .bearer_auth("pa-token").json(&json!({})).send().await.unwrap()
            .error_for_status().unwrap().json().await.unwrap();
        assert_eq!(thread["rotated"], true);
        assert!(thread["archived_episode_id"].is_null(), "{thread}");
        assert!(thread["active_session_cursor"].is_null());
        // Rotation updates the desktop immediately. The Relay cursor follows
        // when the desktop publishes its next PA summary.
        tokio::time::timeout(Duration::from_secs(5), async {
            while !read_state().await["pa_state"]["active_session_cursor"].is_null() {
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        }).await.unwrap();
        let fresh = send("fresh-thread", "new topic").await;
        assert_ne!(fresh["session_id"], from_message_id);
        let fresh_id = crate::messaging::pa_local::active_session_id(&ctx).unwrap().parse().unwrap();
        crate::kill_session(axum::extract::Extension(ctx.clone()), axum::extract::Path(fresh_id)).await.unwrap();
        bridge_server.abort();
        peer_server.abort();
        crate::kill_session(axum::extract::Extension(ctx.clone()), axum::extract::Path(new_local_id)).await.unwrap();
        runtime_host.abort();

        crate::kill_session(axum::extract::Extension(ctx), axum::extract::Path(local_id)).await.unwrap();
        server.abort();
    }

    #[tokio::test]
    async fn binding_snapshots_never_queue_history_ahead_of_setup_or_commands() {
        use tokio_tungstenite::{tungstenite::protocol::Role, WebSocketStream};

        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "replay".into());
        let path = dir.path().join("runtime.sqlite");
        ctx.runtimes.open(&path).unwrap();
        let publication = serde_json::from_value(json!({
            "runtime":"dsh", "boot_id":"fixture",
            "sessions":[{"session_id":"history","dto":{"status":"idle"},"events":[]}]
        })).unwrap();
        let id = ctx.runtimes.publish(&ctx, publication).unwrap()["sessions"][0]["id"]
            .as_u64().unwrap();
        rusqlite::Connection::open(path).unwrap().execute(
            "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<12000)
             INSERT INTO runtime_events(session_id,event_key,kind,payload,ts)
             SELECT ?1,i,CASE WHEN i%2=0 THEN 'session.status' ELSE 'message' END,'{}',i FROM n",
            [id],
        ).unwrap();
        let image = crate::session_images::from_base64("image/png", "YWJj").unwrap();
        let manager = CloudSyncManager::with_config_path(ctx.clone(), dir.path().join("cloud-sync.json"));
        for kind in [BackendKind::SelfHosted, BackendKind::AccountRelay] {
            // Preload the burst before polling the agent. On the current-thread
            // runtime the setup tasks cannot finish between these ready reads.
            let (client, server) = tokio::io::duplex(32 * 1024);
            let socket = WebSocketStream::from_raw_socket(client, Role::Client, None).await;
            let mut center = WebSocketStream::from_raw_socket(server, Role::Server, None).await;
            let expires = now_ms() + 30_000;
            let mut frames = vec![
                json!({"type":"server.hello","sync_enabled":true,"binding_count":1}),
                json!({"type":"pairing.bound","binding_count":2}),
                json!({"type":"binding.changed","sync_enabled":true,"binding_count":1}),
                json!({"type":"command","command_id":"old","local_session_id":id,
                    "kind":"input","payload":{},"expires_at":0}),
                json!({"type":"setup.request","request_id":"expired","kind":"image",
                    "payload":{},"expires_at":0}),
                json!({"type":"setup.request","request_id":"page","kind":"history",
                    "payload":{"local_session_id":id,"limit":2},"expires_at":expires}),
            ];
            frames.extend((0..15).map(|i| json!({
                "type":"setup.request","request_id":i.to_string(),"kind":"image",
                "payload":{"id":image["id"],"offset":0},"expires_at":expires
            })));
            for frame in frames {
                center.send(Message::Text(frame.to_string())).await.unwrap();
            }
            let agent = manager.clone();
            let task = tokio::spawn(async move {
                agent.run_agent_socket(socket, 0, "fixture".into(), kind, false, false).await
            });
            tokio::time::timeout(Duration::from_secs(3), async {
                let mut snapshots = 0;
                let mut replies = HashSet::new();
                let mut command = false;
                loop {
                    let message = center.next().await.unwrap().unwrap();
                    let frame: Value = serde_json::from_str(message.to_text().unwrap()).unwrap();
                    match frame["type"].as_str().unwrap() {
                        "ping" => {}
                        "hello" if frame["sessions"].as_array().unwrap().is_empty() => {}
                        "hello" => {
                            assert_eq!(frame["sessions"][0]["local_id"], id);
                            assert!(frame["capabilities"].as_array().unwrap().iter()
                                .any(|c| c == kode_relay_protocol::FEATURE_SETUP_HISTORY));
                            snapshots += 1;
                        }
                        "command.result" => {
                            assert_eq!(frame["status"], "expired");
                            command = true;
                        }
                        "setup.result" => {
                            let request = frame["request_id"].as_str().unwrap();
                            assert!(replies.insert(request.to_owned()));
                            if request == "expired" {
                                assert_eq!(frame["status"], 409);
                            } else {
                                assert_eq!(frame["status"], 200, "{frame}");
                                if request == "page" {
                                    let events = frame["body"]["events"].as_array().unwrap();
                                    assert_eq!(events.len(), 2);
                                    assert_eq!(events[0]["ts"], 11997);
                                    assert_eq!(events[1]["ts"], 11999);
                                } else {
                                    assert_eq!(frame["body"]["data"], "YWJj");
                                }
                            }
                        }
                        "event" => {
                            assert_eq!(frame["event"]["payload"]["text"], "live", "unexpected replay");
                            break;
                        }
                        _ => panic!("unexpected frame: {frame}"),
                    }
                    if replies.len() == 17 && command && snapshots >= 3 {
                        ctx.bus.emit(crate::EventEnvelope::new(id, "message", json!({"text":"live"})));
                    }
                }
            }).await.expect("setup and commands stalled behind retained history");
            task.abort();
            let _ = task.await;
        }
    }

    #[test]
    fn configs_written_before_account_relays_stay_self_hosted() {
        let config: CloudSyncConfig = serde_json::from_value(json!({
            "installation_id": "install-1",
            "active_backend_id": "b",
            "backends": [{"id": "b", "name": "Home", "server_url": "https://sync.example.com"}]
        }))
        .expect("legacy config");
        let backend = config.active_backend().unwrap();
        assert_eq!(backend.kind, BackendKind::SelfHosted);
        assert!(backend.account.is_none());
        assert_eq!(idle_state(BackendKind::SelfHosted), "waiting_for_pairing");
        assert_eq!(idle_state(BackendKind::AccountRelay), "standby");
    }

    #[test]
    fn backend_summaries_mark_only_the_active_backend() {
        let mut config = CloudSyncConfig::default();
        config.backends = vec![
            CloudBackendConfig {
                id: "one".into(),
                name: "One".into(),
                server_url: "https://one.example.com".into(),
                ssh_host: Some("one".into()),
                ssh_port: Some(22),
                remote_port: Some(8787),
                deployment_kind: Some("standalone".into()),
                remote_deploy_dir: None,
                managed: true,
                device_id: None,
                device_token: None,
                monitor_token: None,
                command_receipts: VecDeque::new(),
                kind: BackendKind::SelfHosted,
                account: None,
            },
            CloudBackendConfig {
                id: "two".into(),
                name: "Two".into(),
                server_url: "https://two.example.com".into(),
                ssh_host: None,
                ssh_port: None,
                remote_port: None,
                deployment_kind: None,
                remote_deploy_dir: None,
                managed: false,
                device_id: None,
                device_token: None,
                monitor_token: None,
                command_receipts: VecDeque::new(),
                kind: BackendKind::SelfHosted,
                account: None,
            },
        ];
        config.active_backend_id = Some("two".into());

        let summaries = backend_summaries(&config);
        assert!(!summaries[0].active);
        assert!(summaries[1].active);
        assert!(summaries[0].managed);
    }


    /// Status surfaces are pushed changes instead of polling: writes to the
    /// status and saved config both wake subscribers; reads do not.
    #[tokio::test]
    async fn status_writes_and_config_saves_wake_subscribers() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(kode_core::config::Config::default(), "status-push".into());
        let manager = CloudSyncManager::with_config_path(ctx, dir.path().join("cloud-sync.json"));
        let mut changes = manager.subscribe_status();
        changes.mark_unchanged();

        let _ = manager.status();
        assert!(!changes.has_changed().unwrap());

        manager.status_mut().connected = true;
        tokio::time::timeout(Duration::from_secs(1), changes.changed()).await.unwrap().unwrap();
        assert!(manager.status().connected);

        let config = manager.inner.config.lock().clone();
        manager.save_config(&config).unwrap();
        tokio::time::timeout(Duration::from_secs(1), changes.changed()).await.unwrap().unwrap();
    }

    #[tokio::test]
    async fn incremental_gui_events_project_bot_by_local_id() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(kode_core::config::Config::default(), "gui-bot".into());
        let hub = crate::messaging::Hub::open(
            crate::messaging::Config {
                node_id: "test-node".into(),
                database: dir.path().join("bots.sqlite"),
                peers: vec![],
            },
            &ctx,
        ).unwrap();
        hub.store.save_document("bots", 0, json!({"bots":[{
            "id":"fox","name":"Fox","backend_key":"claude",
            "avatar":"data:image/png;base64,iVBORw0KGgo=",
            "main_session":{"runtime":"gui","session_id":"kode:runtime:gui:7"}
        }]})).unwrap();
        let manager = CloudSyncManager::with_config_path(ctx, dir.path().join("cloud-sync.json"));
        for kind in ["session.created", "session.updated"] {
            let event = crate::EventEnvelope::new(7, kind, json!({"runtime":"gui"}));
            let mut frames = Vec::new();
            let mut sink = futures_util::sink::unfold(&mut frames, |frames, message: Message| {
                frames.push(message);
                std::future::ready(Ok::<_, std::convert::Infallible>(frames))
            });
            manager.send_event(&mut sink, event).await.unwrap();
            let frame: Value = serde_json::from_str(frames[0].to_text().unwrap()).unwrap();
            let dto = &frame["event"]["payload"];
            assert_eq!(dto["bot_id"], "fox", "{frame}");
            assert_eq!(dto["avatar_image"]["mime"], "image/png");
            assert!(dto.get("local_id").is_none());
        }
    }

    /// The desktop `BridgeBus` semantic seq must survive the agent wire hop so
    /// the center can publish it as `upstream_seq` to phones.
    #[tokio::test]
    async fn send_event_preserves_semantic_seq_for_agent_wire() {
        struct Frames(Vec<Message>);
        impl futures_util::Sink<Message> for Frames {
            type Error = std::convert::Infallible;
            fn poll_ready(self: std::pin::Pin<&mut Self>, _: &mut std::task::Context<'_>) -> std::task::Poll<Result<(), Self::Error>> {
                std::task::Poll::Ready(Ok(()))
            }
            fn start_send(mut self: std::pin::Pin<&mut Self>, item: Message) -> Result<(), Self::Error> {
                self.0.push(item);
                Ok(())
            }
            fn poll_flush(self: std::pin::Pin<&mut Self>, _: &mut std::task::Context<'_>) -> std::task::Poll<Result<(), Self::Error>> {
                std::task::Poll::Ready(Ok(()))
            }
            fn poll_close(self: std::pin::Pin<&mut Self>, _: &mut std::task::Context<'_>) -> std::task::Poll<Result<(), Self::Error>> {
                std::task::Poll::Ready(Ok(()))
            }
        }
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(kode_core::config::Config::default(), "seq-wire".into());
        let manager = CloudSyncManager::with_config_path(ctx, dir.path().join("cloud-sync.json"));
        let mut event = crate::EventEnvelope::new(7, "message", json!({"text": "hello"}));
        event.seq = Some(91);
        let mut frames = Frames(Vec::new());
        manager.send_event(&mut frames, event.clone()).await.unwrap();
        let frame: Value = serde_json::from_str(frames.0[0].to_text().unwrap()).unwrap();
        assert_eq!(frame["type"], "event");
        let agent: kode_relay_protocol::AgentEnvelope =
            serde_json::from_value(frame["event"].clone()).unwrap();
        assert_eq!(agent.seq, Some(91));
        assert_eq!(agent.session_id, 7);
        // Direct cross-check against the shared wire type.
        let agent: kode_relay_protocol::AgentEnvelope =
            serde_json::from_value(serde_json::to_value(&event).unwrap()).unwrap();
        assert_eq!(agent.seq, Some(91));
        // PTY bytes never leave the desktop and never consume a semantic seq.
        let pty = crate::EventEnvelope::new(7, "pty_bytes", json!({}));
        manager.send_event(&mut frames, pty).await.unwrap();
        assert_eq!(frames.0.len(), 1);
    }
}

/// Execute against the bridge that owns a native CLI, without creating another runtime.
pub async fn execute_local_command(
    ctx: &crate::Ctx,
    id: u64,
    kind: &str,
    payload: Value,
) -> Result<(), String> {
    match kind {
        "input" => match payload.get("text").and_then(Value::as_str) {
            Some(text) => crate::submit_text_input(ctx, id, text)
                .await
                .map_err(|error| error.to_string()),
            None => Err("input command is missing text".into()),
        },
        "interrupt" => crate::interrupt_session(ctx, id).map_err(|error| error.to_string()),
        "delete" | "release" => crate::delete_session_with_reason(ctx, id, payload["reason"].as_str()),
        "archive_terminal_session" => {
            let thread = payload["session_uuid"].as_str().ok_or("Missing saved conversation identity")?;
            crate::archive_idle_terminal(ctx, id, thread)
        },
        "rename" => {
            let title = payload
                .get("title")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|title| !title.is_empty() && title.chars().count() <= 200)
                .ok_or("rename command requires a 1-200 character title")?;
            crate::messaging::native_title::pin(ctx, id, title).map_err(|e| e.to_string())?;
            crate::messaging::native_title::flush(&ctx.sessions, id).await.map_err(|e| e.to_string())?;
            Ok(())
        }
        "answer" if payload.get("response").is_some() => {
            match (ctx.acp.get(id), payload["request_id"].as_str()) {
                (Some(client), Some(request_id)) => {
                    client
                        .respond(request_id, payload["response"].clone())
                        .await
                }
                _ => Err("Structured response requires an ACP session and request_id".into()),
            }
        }
        "answer" => match payload.get("choice_index").and_then(Value::as_u64) {
            Some(choice) => {
                let submit = payload
                    .get("submit")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                crate::submit_question_answer(
                    ctx,
                    id,
                    payload.get("question_id").and_then(Value::as_str),
                    choice as u32,
                    payload.get("free_text").and_then(Value::as_str),
                    submit,
                )
                .await
                .map_err(|error| error.to_string())
            }
            None => Err("answer command is missing choice_index".into()),
        },
        "plan_response" => match payload.get("accept").and_then(Value::as_bool) {
            Some(accept) => {
                crate::respond_plan(
                    ctx,
                    id,
                    payload.get("plan_id").and_then(Value::as_str),
                    accept,
                )
                .await
            }
            None => Err("plan response command is missing accept".into()),
        },
        "model" => match payload.get("model").and_then(Value::as_str) {
            Some(model) => crate::set_session_model_with_effort(ctx, id, model, payload["reasoning_effort"].as_str()).await,
            None => Err("model command is missing model".into()),
        },
        "mode" => match payload.get("mode").and_then(Value::as_str) {
            Some(mode) => crate::set_session_permission_mode(ctx, id, mode)
                .await
                .map(|_| ()),
            None => Err("mode command is missing mode".into()),
        },
        _ => Err(format!("unsupported cloud command: {kind}")),
    }
}

#[cfg(test)]
#[tokio::test]
async fn cloud_sync_rejects_internal_partner_create_command() {
    use tokio_tungstenite::{tungstenite::protocol::Role, WebSocketStream};

    let dir = tempfile::tempdir().unwrap();
    let ctx = crate::build_test_ctx(Default::default(), "cloud-test".into());
    let manager = CloudSyncManager::with_config_path(ctx, dir.path().join("sync.json"));
    let (client, server) = tokio::io::duplex(4096);
    let mut socket = WebSocketStream::from_raw_socket(client, Role::Client, None).await;
    let mut relay = WebSocketStream::from_raw_socket(server, Role::Server, None).await;
    manager.handle_command(
        &mut socket, "internal-create".into(), 1,
        crate::mobile_setup::PARTNER_CREATE_SESSION.into(), json!({}), now_ms() + 30_000,
    ).await.unwrap();
    let message = relay.next().await.unwrap().unwrap();
    let result: Value = serde_json::from_str(message.to_text().unwrap()).unwrap();
    assert_eq!(result["status"], "failed");
    assert_eq!(result["command_id"], "internal-create");
    assert!(result.to_string().contains("unsupported runtime command"));
}
