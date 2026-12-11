//! Tauri command adapter; implementations live in kode-engine.
#[allow(unused_imports)]
use kode_core::{EndpointId, SessionId};
#[allow(unused_imports)]
use kode_engine::{
    backend_admin::*, cloud_sync::CloudSyncManager, memory::MemoryHandle,
    shell_pty::ShellPtyManager, specops::SpecOpsSession, state::AppState, workspace::*,
};
#[allow(unused_imports)]
use serde_json::Value;
#[allow(unused_imports)]
use std::sync::Arc;
#[allow(unused_imports)]
use tauri::{ipc::Channel, AppHandle};

#[tauri::command]
pub fn detect_known_backends(app: AppHandle) -> Result<Vec<DetectedBackend>, String> {
    Ok(kode_engine::backend_admin::detect_known_backends(
        crate::engine(&app).require::<AppState>()?,
    ))
}

#[tauri::command]
pub async fn backend_save(request: BackendSaveRequest, app: AppHandle) -> Result<(), String> {
    kode_engine::backend_admin::backend_save(
        request,
        crate::engine(&app).clone(),
        crate::engine(&app).require::<AppState>()?,
    )
    .await
}

#[tauri::command]
pub async fn backend_delete(key: String, app: AppHandle) -> Result<(), String> {
    kode_engine::backend_admin::backend_delete(
        key,
        crate::engine(&app).clone(),
        crate::engine(&app).require::<AppState>()?,
    )
    .await
}

#[tauri::command]
pub async fn backend_set_enabled(key: String, enabled: bool, app: AppHandle) -> Result<(), String> {
    kode_engine::backend_admin::backend_set_enabled(
        key,
        enabled,
        crate::engine(&app).clone(),
        crate::engine(&app).require::<AppState>()?,
    )
    .await
}
