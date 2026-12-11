//! Tauri command adapter; implementations live in kode-engine.
#[allow(unused_imports)]
use kode_core::{EndpointId, SessionId};
#[allow(unused_imports)]
use kode_engine::{
    backend_install::*, cloud_sync::CloudSyncManager, memory::MemoryHandle,
    shell_pty::ShellPtyManager, specops::SpecOpsSession, state::AppState, workspace::*,
};
#[allow(unused_imports)]
use serde_json::Value;
#[allow(unused_imports)]
use std::sync::Arc;
#[allow(unused_imports)]
use tauri::{ipc::Channel, AppHandle};

#[tauri::command]
pub async fn backend_catalog(app: AppHandle) -> Result<Vec<CatalogEntry>, String> {
    kode_engine::backend_install::backend_catalog(crate::engine(&app).require::<AppState>()?).await
}

#[tauri::command]
pub async fn backend_install(key: String, app: AppHandle) -> Result<ConfigureOutcome, String> {
    kode_engine::backend_install::backend_install(
        key,
        crate::engine(&app).clone(),
        crate::engine(&app).require::<AppState>()?,
    )
    .await
}

#[tauri::command]
pub async fn backend_configure(key: String, app: AppHandle) -> Result<ConfigureOutcome, String> {
    kode_engine::backend_install::backend_configure(
        key,
        crate::engine(&app).clone(),
        crate::engine(&app).require::<AppState>()?,
    )
    .await
}
