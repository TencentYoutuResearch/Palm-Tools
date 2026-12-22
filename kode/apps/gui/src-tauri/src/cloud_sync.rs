//! Tauri command adapter; implementations live in kode-engine.
#[allow(unused_imports)]
use kode_core::{EndpointId, SessionId};
#[allow(unused_imports)]
use kode_engine::{
    cloud_sync::CloudSyncManager, cloud_sync::*, memory::MemoryHandle, shell_pty::ShellPtyManager,
    specops::SpecOpsSession, state::AppState, workspace::*,
};
#[allow(unused_imports)]
use serde_json::Value;
#[allow(unused_imports)]
use std::sync::Arc;
#[allow(unused_imports)]
use tauri::{ipc::Channel, AppHandle};

#[tauri::command]
pub async fn cloud_sync_status(app: AppHandle) -> Result<CloudSyncStatus, String> {
    kode_engine::cloud_sync::cloud_sync_status(crate::engine(&app).require::<CloudSyncManager>()?)
        .await
}

#[tauri::command]
pub async fn cloud_sync_workers(app: AppHandle) -> Result<Value, String> {
    kode_engine::cloud_sync::cloud_sync_workers(crate::engine(&app).require::<CloudSyncManager>()?)
        .await
}

#[tauri::command]
pub async fn cloud_sync_rename_worker(
    worker_id: String,
    display_name: String,
    app: AppHandle,
) -> Result<Value, String> {
    kode_engine::cloud_sync::cloud_sync_rename_worker(
        crate::engine(&app).require::<CloudSyncManager>()?,
        worker_id,
        display_name,
    )
    .await
}

#[tauri::command]
pub async fn cloud_sync_remove_worker(worker_id: String, app: AppHandle) -> Result<Value, String> {
    kode_engine::cloud_sync::cloud_sync_remove_worker(
        crate::engine(&app).require::<CloudSyncManager>()?,
        worker_id,
    )
    .await
}

#[tauri::command]
pub async fn cloud_sync_worker_inventory(
    worker_id: String,
    app: AppHandle,
) -> Result<Value, String> {
    kode_engine::cloud_sync::cloud_sync_worker_inventory(
        crate::engine(&app).require::<CloudSyncManager>()?,
        worker_id,
    )
    .await
}

#[tauri::command]
pub async fn cloud_sync_worker_sessions(
    worker_id: String,
    app: AppHandle,
) -> Result<Value, String> {
    kode_engine::cloud_sync::cloud_sync_worker_sessions(
        crate::engine(&app).require::<CloudSyncManager>()?,
        worker_id,
    )
    .await
}

#[tauri::command]
pub async fn cloud_sync_worker_history(
    worker_id: String,
    session_id: i64,
    from: u64,
    limit: usize,
    before: Option<u64>,
    app: AppHandle,
) -> Result<Value, String> {
    kode_engine::cloud_sync::cloud_sync_worker_history(
        crate::engine(&app).require::<CloudSyncManager>()?,
        worker_id,
        session_id,
        from,
        limit,
        before,
    )
    .await
}

#[tauri::command]
pub async fn cloud_sync_worker_command(
    worker_id: String,
    session_id: i64,
    op: String,
    body: Value,
    app: AppHandle,
) -> Result<Value, String> {
    kode_engine::cloud_sync::cloud_sync_worker_command(
        crate::engine(&app).require::<CloudSyncManager>()?,
        worker_id,
        session_id,
        op,
        body,
    )
    .await
}

#[tauri::command]
pub async fn cloud_sync_worker_backends(
    worker_id: String,
    app: AppHandle,
) -> Result<Value, String> {
    kode_engine::cloud_sync::cloud_sync_worker_backends(
        crate::engine(&app).require::<CloudSyncManager>()?,
        worker_id,
    )
    .await
}

#[tauri::command]
pub async fn cloud_sync_worker_models(
    worker_id: String,
    backend_key: String,
    app: AppHandle,
) -> Result<Value, String> {
    kode_engine::cloud_sync::cloud_sync_worker_models(
        crate::engine(&app).require::<CloudSyncManager>()?,
        worker_id,
        backend_key,
    )
    .await
}

#[tauri::command]
pub async fn cloud_sync_worker_directories(
    worker_id: String,
    path: Option<String>,
    show_hidden: bool,
    app: AppHandle,
) -> Result<Value, String> {
    kode_engine::cloud_sync::cloud_sync_worker_directories(
        crate::engine(&app).require::<CloudSyncManager>()?,
        worker_id,
        path,
        show_hidden,
    )
    .await
}

#[tauri::command]
pub async fn cloud_sync_worker_attachments(
    worker_id: String,
    paths: Vec<String>,
    app: AppHandle,
) -> Result<Vec<String>, String> {
    kode_engine::cloud_sync::cloud_sync_worker_attachments(
        crate::engine(&app).require::<CloudSyncManager>()?,
        worker_id,
        paths,
    )
    .await
}

#[tauri::command]
pub async fn cloud_sync_worker_create_session(
    worker_id: String,
    body: Value,
    app: AppHandle,
) -> Result<Value, String> {
    kode_engine::cloud_sync::cloud_sync_worker_create_session(
        crate::engine(&app).require::<CloudSyncManager>()?,
        worker_id,
        body,
    )
    .await
}

#[tauri::command]
pub async fn cloud_sync_create_pairing(
    server_url: String,
    app: AppHandle,
) -> Result<CloudPairingPayload, String> {
    kode_engine::cloud_sync::cloud_sync_create_pairing(
        crate::engine(&app).require::<CloudSyncManager>()?,
        server_url,
    )
    .await
}

#[tauri::command]
pub async fn cloud_sync_activate_backend(
    backend_id: String,
    app: AppHandle,
) -> Result<CloudSyncStatus, String> {
    kode_engine::cloud_sync::cloud_sync_activate_backend(
        crate::engine(&app).require::<CloudSyncManager>()?,
        backend_id,
    )
    .await
}

#[tauri::command]
pub async fn cloud_account_send_code(
    server_url: String,
    email: String,
    app: AppHandle,
) -> Result<Value, String> {
    kode_engine::cloud_sync::cloud_account_send_code(
        crate::engine(&app).require::<CloudSyncManager>()?,
        server_url,
        email,
    )
    .await
}

#[tauri::command]
pub async fn cloud_account_sign_in(
    code: String,
    app: AppHandle,
) -> Result<CloudSyncStatus, String> {
    kode_engine::cloud_sync::cloud_account_sign_in(
        crate::engine(&app).require::<CloudSyncManager>()?,
        code,
    )
    .await
}

#[tauri::command]
pub async fn cloud_account_sign_out(
    backend_id: String,
    app: AppHandle,
) -> Result<CloudSyncStatus, String> {
    kode_engine::cloud_sync::cloud_account_sign_out(
        crate::engine(&app).require::<CloudSyncManager>()?,
        backend_id,
    )
    .await
}

#[tauri::command]
pub async fn cloud_account_methods(server_url: String, app: AppHandle) -> Result<Value, String> {
    kode_engine::cloud_sync::cloud_account_methods(
        crate::engine(&app).require::<CloudSyncManager>()?,
        server_url,
    )
    .await
}

#[tauri::command]
pub async fn cloud_account_linked(app: AppHandle) -> Result<Value, String> {
    kode_engine::cloud_sync::cloud_account_linked(
        crate::engine(&app).require::<CloudSyncManager>()?,
    )
    .await
}

#[tauri::command]
pub async fn cloud_palmx_start(
    server_url: Option<String>,
    purpose: String,
    app: AppHandle,
) -> Result<Value, String> {
    kode_engine::cloud_sync::cloud_palmx_start(
        crate::engine(&app).require::<CloudSyncManager>()?,
        server_url,
        purpose,
    )
    .await
}

#[tauri::command]
pub async fn cloud_palmx_poll(app: AppHandle) -> Result<Value, String> {
    kode_engine::cloud_sync::cloud_palmx_poll(crate::engine(&app).require::<CloudSyncManager>()?)
        .await
}

#[tauri::command]
pub async fn cloud_palmx_cancel(app: AppHandle) -> Result<Value, String> {
    kode_engine::cloud_sync::cloud_palmx_cancel(crate::engine(&app).require::<CloudSyncManager>()?)
        .await
}

#[tauri::command]
pub fn account_default_relay() -> String {
    kode_engine::cloud_sync::account_default_relay()
}

#[tauri::command]
pub async fn cloud_account_profile(app: AppHandle) -> Result<Value, String> {
    kode_engine::cloud_sync::cloud_account_profile(
        crate::engine(&app).require::<CloudSyncManager>()?,
    )
    .await
}

#[tauri::command]
pub async fn cloud_account_set_name(name: String, app: AppHandle) -> Result<Value, String> {
    kode_engine::cloud_sync::cloud_account_set_name(
        crate::engine(&app).require::<CloudSyncManager>()?,
        name,
    )
    .await
}

#[tauri::command]
pub async fn cloud_palm_sign_in(
    server_url: String,
    session_id: String,
    app: AppHandle,
) -> Result<Value, String> {
    kode_engine::cloud_sync::cloud_palm_sign_in(
        crate::engine(&app).require::<CloudSyncManager>()?,
        server_url,
        session_id,
    )
    .await
}

#[tauri::command]
pub async fn cloud_palm_start(server_url: String, app: AppHandle) -> Result<Value, String> {
    kode_engine::cloud_sync::cloud_palm_start(
        crate::engine(&app).require::<CloudSyncManager>()?,
        server_url,
    )
    .await
}

#[tauri::command]
pub async fn cloud_palm_poll(app: AppHandle) -> Result<Value, String> {
    kode_engine::cloud_sync::cloud_palm_poll(crate::engine(&app).require::<CloudSyncManager>()?)
        .await
}

#[tauri::command]
pub async fn cloud_palm_cancel(app: AppHandle) -> Result<Value, String> {
    kode_engine::cloud_sync::cloud_palm_cancel(crate::engine(&app).require::<CloudSyncManager>()?)
        .await
}

#[tauri::command]
pub async fn cloud_palmx_unbind(app: AppHandle) -> Result<Value, String> {
    kode_engine::cloud_sync::cloud_palmx_unbind(crate::engine(&app).require::<CloudSyncManager>()?)
        .await
}

#[tauri::command]
pub async fn cloud_account_devices(request: Value, app: AppHandle) -> Result<Value, String> {
    kode_engine::cloud_sync::cloud_account_devices(
        crate::engine(&app).require::<CloudSyncManager>()?,
        request,
    )
    .await
}
