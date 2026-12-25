//! Desktop bindings proxy cloud ownership to the shared Kode service.
pub use kode_bridge::cloud_sync::{
    normalize_server_url, CloudBackendSummary, CloudPairingPayload, CloudSyncStatus,
};
use serde_json::{json, Value};
use std::sync::Arc;
use crate::host::State;

pub struct CloudSyncManager {
    ctx: Arc<kode_bridge::Ctx>,
}
impl CloudSyncManager {
    pub fn new(ctx: Arc<kode_bridge::Ctx>) -> Self {
        Self { ctx }
    }
    pub fn start_saved(&self) {
        crate::backend_runtime::start(self.ctx.clone());
    }
    pub async fn status(&self) -> Result<CloudSyncStatus, String> {
        decode(crate::backend_runtime::call("/cloud/status", None).await?)
    }
    pub async fn list_workers(&self) -> Result<Value, String> {
        kode_bridge::cloud_sync::CloudSyncManager::new(self.ctx.clone())
            .list_workers()
            .await
    }
    pub async fn rename_worker(&self, worker_id: &str, display_name: &str) -> Result<Value, String> {
        kode_bridge::cloud_sync::CloudSyncManager::new(self.ctx.clone())
            .rename_worker(worker_id, display_name)
            .await
    }
    pub async fn list_bindings(&self) -> Result<Value, String> {
        kode_bridge::cloud_sync::CloudSyncManager::new(self.ctx.clone())
            .list_bindings()
            .await
    }
    pub async fn revoke_binding(&self, binding_id: &str) -> Result<(), String> {
        kode_bridge::cloud_sync::CloudSyncManager::new(self.ctx.clone())
            .revoke_binding(binding_id)
            .await
    }
    pub async fn remove_worker(&self, worker_id: &str) -> Result<Value, String> {
        decode(
            crate::backend_runtime::call(
                "/cloud/remove_worker",
                Some(json!({"worker_id":worker_id})),
            )
            .await?,
        )
    }
    pub async fn worker_inventory(&self, worker_id: &str) -> Result<Value, String> {
        kode_bridge::cloud_sync::CloudSyncManager::new(self.ctx.clone())
            .worker_inventory(worker_id)
            .await
    }
    pub async fn worker_sessions(&self, worker_id: &str) -> Result<Value, String> {
        kode_bridge::cloud_sync::CloudSyncManager::new(self.ctx.clone())
            .worker_sessions(worker_id)
            .await
    }
    pub async fn worker_session_history(
        &self,
        worker_id: &str,
        session_id: i64,
        from: u64,
        limit: usize,
        before: Option<u64>,
    ) -> Result<Value, String> {
        kode_bridge::cloud_sync::CloudSyncManager::new(self.ctx.clone())
            .worker_session_history(worker_id, session_id, from, limit, before)
            .await
    }
    pub async fn worker_session_command(
        &self,
        worker_id: &str,
        session_id: i64,
        op: &str,
        body: Value,
    ) -> Result<Value, String> {
        kode_bridge::cloud_sync::CloudSyncManager::new(self.ctx.clone())
            .worker_session_command(worker_id, session_id, op, body)
            .await
    }
    pub async fn worker_backends(&self, worker_id: &str) -> Result<Value, String> {
        kode_bridge::cloud_sync::CloudSyncManager::new(self.ctx.clone())
            .worker_backends(worker_id)
            .await
    }
    pub async fn worker_models(
        &self,
        worker_id: &str,
        backend_key: &str,
    ) -> Result<Value, String> {
        kode_bridge::cloud_sync::CloudSyncManager::new(self.ctx.clone())
            .worker_models(worker_id, backend_key)
            .await
    }
    pub async fn worker_directories(
        &self,
        worker_id: &str,
        path: Option<String>,
        show_hidden: bool,
    ) -> Result<Value, String> {
        kode_bridge::cloud_sync::CloudSyncManager::new(self.ctx.clone())
            .worker_directories(worker_id, path.as_deref(), show_hidden)
            .await
    }
    pub async fn worker_attachments(
        &self,
        worker_id: &str,
        paths: &[String],
    ) -> Result<Vec<String>, String> {
        kode_bridge::cloud_sync::CloudSyncManager::new(self.ctx.clone())
            .worker_attachments(worker_id, paths)
            .await
    }
    pub async fn worker_create_session(
        &self,
        worker_id: &str,
        body: Value,
    ) -> Result<Value, String> {
        kode_bridge::cloud_sync::CloudSyncManager::new(self.ctx.clone())
            .worker_create_session(worker_id, body)
            .await
    }
    pub async fn configure_and_create_pairing(
        &self,
        server_url: String,
    ) -> Result<CloudPairingPayload, String> {
        decode(
            crate::backend_runtime::call("/cloud/pair", Some(json!({"server_url":server_url})))
                .await?,
        )
    }
    pub async fn activate_backend(&self, backend_id: &str) -> Result<CloudSyncStatus, String> {
        decode(
            crate::backend_runtime::call("/cloud/activate", Some(json!({"backend_id":backend_id})))
                .await?,
        )
    }
    pub async fn upsert_managed_backend(
        &self,
        name: String,
        server_url: String,
        ssh_host: String,
        ssh_port: u16,
        remote_port: u16,
        deployment_kind: String,
        remote_deploy_dir: Option<String>,
    ) -> Result<CloudBackendSummary, String> {
        decode(crate::backend_runtime::call("/cloud/backend",Some(json!({"name":name,"server_url":server_url,"ssh_host":ssh_host,"ssh_port":ssh_port,"remote_port":remote_port,"deployment_kind":deployment_kind,"remote_deploy_dir":remote_deploy_dir}))).await?)
    }
    pub async fn account_send_code(&self, server_url: String, email: String) -> Result<Value, String> {
        crate::backend_runtime::call(
            "/cloud/account/code",
            Some(json!({"server_url":server_url,"email":email})),
        )
        .await
    }
    pub async fn account_sign_in(&self, code: String) -> Result<CloudSyncStatus, String> {
        decode(crate::backend_runtime::call("/cloud/account/sign_in", Some(json!({"code":code}))).await?)
    }
    pub async fn account_call(&self, path: &str, body: Value) -> Result<Value, String> {
        crate::backend_runtime::call(path, Some(body)).await
    }
    pub async fn account_sign_out(&self, backend_id: String) -> Result<CloudSyncStatus, String> {
        decode(
            crate::backend_runtime::call(
                "/cloud/account/sign_out",
                Some(json!({"backend_id":backend_id})),
            )
            .await?,
        )
    }
}
/// Forwards the service's status stream to the webview as `cloud-status`,
/// so the sidebar and the account pane follow the agent socket connecting
/// or dropping without reading on a timer. Reconnects when the service
/// restarts; a service too old to stream just leaves surfaces reading
/// status on open.
pub fn start_status_feed(app: crate::host::AppHandle) {
    crate::runtime::spawn(async move {
        let mut backoff = std::time::Duration::from_secs(1);
        loop {
            let started = std::time::Instant::now();
            if let Err(error) = forward_status(&app).await {
                tracing::debug!(%error, "cloud status stream closed");
            }
            if started.elapsed() > std::time::Duration::from_secs(30) {
                backoff = std::time::Duration::from_secs(1);
            }
            tokio::time::sleep(backoff).await;
            backoff = (backoff * 2).min(std::time::Duration::from_secs(30));
        }
    });
}

async fn forward_status(app: &crate::host::AppHandle) -> Result<(), String> {
    use futures_util::StreamExt;

    use tokio_tungstenite::tungstenite::{client::IntoClientRequest, http::HeaderValue, Message};
    let (_, document, token) = crate::workbench_state::connection()
        .await
        .map_err(|e| e.to_string())?;
    let base = document.trim_end_matches("/workbench/documents/session-index");
    let url = format!("ws{}/cloud/status/ws", base.strip_prefix("http").ok_or("unexpected service URL")?);
    let mut request = url.into_client_request().map_err(|e| e.to_string())?;
    request.headers_mut().insert(
        "Authorization",
        HeaderValue::from_str(&format!("Bearer {}", token.trim())).map_err(|e| e.to_string())?,
    );
    let (mut socket, _) = tokio_tungstenite::connect_async(request)
        .await
        .map_err(|e| e.to_string())?;
    while let Some(message) = socket.next().await {
        if let Message::Text(text) = message.map_err(|e| e.to_string())? {
            let status: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
            let _ = app.emit("cloud-status", status);
        }
    }
    Ok(())
}

fn decode<T: serde::de::DeserializeOwned>(value: Value) -> Result<T, String> {
    serde_json::from_value(value).map_err(|e| e.to_string())
}
pub async fn cloud_sync_status(
    manager: State<CloudSyncManager>,
) -> Result<CloudSyncStatus, String> {
    manager.status().await
}
pub async fn cloud_sync_workers(
    manager: State<CloudSyncManager>,
) -> Result<Value, String> {
    manager.list_workers().await
}
pub async fn cloud_sync_rename_worker(
    manager: State<CloudSyncManager>,
    worker_id: String,
    display_name: String,
) -> Result<Value, String> {
    manager.rename_worker(&worker_id, &display_name).await
}
pub async fn cloud_sync_remove_worker(
    manager: State<CloudSyncManager>,
    worker_id: String,
) -> Result<Value, String> {
    manager.remove_worker(&worker_id).await
}
pub async fn cloud_sync_bindings(
    manager: State<CloudSyncManager>,
) -> Result<Value, String> {
    manager.list_bindings().await
}
pub async fn cloud_sync_revoke_binding(
    manager: State<CloudSyncManager>,
    binding_id: String,
) -> Result<(), String> {
    manager.revoke_binding(&binding_id).await
}
pub async fn cloud_sync_worker_inventory(
    manager: State<CloudSyncManager>,
    worker_id: String,
) -> Result<Value, String> {
    manager.worker_inventory(&worker_id).await
}
pub async fn cloud_sync_worker_sessions(
    manager: State<CloudSyncManager>,
    worker_id: String,
) -> Result<Value, String> {
    manager.worker_sessions(&worker_id).await
}
pub async fn cloud_sync_worker_history(
    manager: State<CloudSyncManager>,
    worker_id: String,
    session_id: i64,
    from: u64,
    limit: usize,
    before: Option<u64>,
) -> Result<Value, String> {
    manager
        .worker_session_history(&worker_id, session_id, from, limit, before)
        .await
}
pub async fn cloud_sync_worker_command(
    manager: State<CloudSyncManager>,
    worker_id: String,
    session_id: i64,
    op: String,
    body: Value,
) -> Result<Value, String> {
    manager
        .worker_session_command(&worker_id, session_id, &op, body)
        .await
}
pub async fn cloud_sync_worker_backends(
    manager: State<CloudSyncManager>,
    worker_id: String,
) -> Result<Value, String> {
    manager.worker_backends(&worker_id).await
}
pub async fn cloud_sync_worker_models(
    manager: State<CloudSyncManager>,
    worker_id: String,
    backend_key: String,
) -> Result<Value, String> {
    manager.worker_models(&worker_id, &backend_key).await
}
pub async fn cloud_sync_worker_directories(
    manager: State<CloudSyncManager>,
    worker_id: String,
    path: Option<String>,
    show_hidden: bool,
) -> Result<Value, String> {
    manager
        .worker_directories(&worker_id, path, show_hidden)
        .await
}
pub async fn cloud_sync_worker_attachments(
    manager: State<CloudSyncManager>,
    worker_id: String,
    paths: Vec<String>,
) -> Result<Vec<String>, String> {
    manager.worker_attachments(&worker_id, &paths).await
}
pub async fn cloud_sync_worker_create_session(
    manager: State<CloudSyncManager>,
    worker_id: String,
    body: Value,
) -> Result<Value, String> {
    manager.worker_create_session(&worker_id, body).await
}
pub async fn cloud_sync_create_pairing(
    manager: State<CloudSyncManager>,
    server_url: String,
) -> Result<CloudPairingPayload, String> {
    manager.configure_and_create_pairing(server_url).await
}
pub async fn cloud_sync_activate_backend(
    manager: State<CloudSyncManager>,
    backend_id: String,
) -> Result<CloudSyncStatus, String> {
    manager.activate_backend(&backend_id).await
}
pub async fn cloud_account_send_code(
    manager: State<CloudSyncManager>,
    server_url: String,
    email: String,
) -> Result<Value, String> {
    manager.account_send_code(server_url, email).await
}
pub async fn cloud_account_sign_in(
    manager: State<CloudSyncManager>,
    code: String,
) -> Result<CloudSyncStatus, String> {
    manager.account_sign_in(code).await
}
pub async fn cloud_account_sign_out(
    manager: State<CloudSyncManager>,
    backend_id: String,
) -> Result<CloudSyncStatus, String> {
    manager.account_sign_out(backend_id).await
}
pub async fn cloud_account_methods(
    manager: State<CloudSyncManager>,
    server_url: String,
) -> Result<Value, String> {
    manager.account_call("/cloud/account/methods", json!({"server_url":server_url})).await
}
pub async fn cloud_account_linked(manager: State<CloudSyncManager>) -> Result<Value, String> {
    manager.account_call("/cloud/account/linked", json!({})).await
}
pub async fn cloud_palmx_start(
    manager: State<CloudSyncManager>,
    server_url: Option<String>,
    purpose: String,
) -> Result<Value, String> {
    manager
        .account_call("/cloud/account/palmx/start", json!({"server_url":server_url,"purpose":purpose}))
        .await
}
pub async fn cloud_palmx_poll(manager: State<CloudSyncManager>) -> Result<Value, String> {
    manager.account_call("/cloud/account/palmx/poll", json!({})).await
}
pub async fn cloud_palmx_cancel(manager: State<CloudSyncManager>) -> Result<Value, String> {
    manager.account_call("/cloud/account/palmx/cancel", json!({})).await
}
/// The relay this machine signs in to by default, read at runtime: the
/// `KODE_RELAY_URL` environment variable, else `[account] relay_url` in
/// `config.toml` (`~/Library/Application Support/kode/` on macOS), else empty (users enter one).
pub fn account_default_relay() -> String {
    std::env::var("KODE_RELAY_URL")
        .ok()
        .or_else(|| kode_core::config::Config::load().account.relay_url)
        .map(|url| url.trim().to_string())
        .unwrap_or_default()
}
pub async fn cloud_account_profile(manager: State<CloudSyncManager>) -> Result<Value, String> {
    manager.account_call("/cloud/account/profile", json!({})).await
}
pub async fn cloud_account_set_name(manager: State<CloudSyncManager>, name: String) -> Result<Value, String> {
    manager.account_call("/cloud/account/name", json!({"name":name})).await
}
pub async fn cloud_palm_sign_in(
    manager: State<CloudSyncManager>,
    server_url: String,
    session_id: String,
) -> Result<Value, String> {
    manager
        .account_call("/cloud/account/palm/sign_in", json!({"server_url":server_url,"session_id":session_id}))
        .await
}
pub async fn cloud_palm_start(manager: State<CloudSyncManager>, server_url: String) -> Result<Value, String> {
    manager.account_call("/cloud/account/palm/start", json!({"server_url":server_url})).await
}
pub async fn cloud_palm_poll(manager: State<CloudSyncManager>) -> Result<Value, String> {
    manager.account_call("/cloud/account/palm/poll", json!({})).await
}
pub async fn cloud_palm_cancel(manager: State<CloudSyncManager>) -> Result<Value, String> {
    manager.account_call("/cloud/account/palm/cancel", json!({})).await
}
pub async fn cloud_palmx_unbind(manager: State<CloudSyncManager>) -> Result<Value, String> {
    manager.account_call("/cloud/account/palmx/unbind", json!({})).await
}
/// Other devices on the signed-in account; `request` is a
/// `kode_bridge::remote_devices::Request` validated by the service.
pub async fn cloud_account_devices(manager: State<CloudSyncManager>, request: Value) -> Result<Value, String> {
    manager.account_call("/cloud/account/devices", request).await
}
