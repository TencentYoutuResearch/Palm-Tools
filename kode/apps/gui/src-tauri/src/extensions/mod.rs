//! Tauri command adapter; implementations live in kode-engine.
#[allow(unused_imports)]
use kode_core::{EndpointId, SessionId};
#[allow(unused_imports)]
use kode_engine::{
    cloud_sync::CloudSyncManager, extensions::*, memory::MemoryHandle, shell_pty::ShellPtyManager,
    specops::SpecOpsSession, state::AppState, workspace::*,
};
#[allow(unused_imports)]
use serde_json::Value;
#[allow(unused_imports)]
use std::sync::Arc;
#[allow(unused_imports)]
use tauri::{ipc::Channel, AppHandle};
pub mod bot_notifications;
pub mod view;
pub use kode_engine::extensions::{backend, manifest};

#[tauri::command]
pub async fn extension_list(app: AppHandle) -> Result<Vec<ExtensionInfo>, String> {
    kode_engine::extensions::extension_list(crate::engine(&app).clone()).await
}

#[tauri::command]
pub async fn extension_install(
    path: String,
    link: bool,
    app: AppHandle,
) -> Result<ExtensionInfo, String> {
    kode_engine::extensions::extension_install(crate::engine(&app).clone(), path, link).await
}

#[tauri::command]
pub async fn extension_uninstall(id: String, app: AppHandle) -> Result<(), String> {
    kode_engine::extensions::extension_uninstall(crate::engine(&app).clone(), id).await
}

#[tauri::command]
pub async fn extension_set_enabled(
    id: String,
    enabled: bool,
    app: AppHandle,
) -> Result<(), String> {
    kode_engine::extensions::extension_set_enabled(crate::engine(&app).clone(), id, enabled).await
}

#[tauri::command]
pub async fn extension_start(
    id: String,
    locale: Option<String>,
    app: AppHandle,
) -> Result<Running, String> {
    kode_engine::extensions::extension_start(crate::engine(&app).clone(), id, locale).await
}

#[tauri::command]
pub async fn extension_restart(id: String, app: AppHandle) -> Result<Running, String> {
    kode_engine::extensions::extension_restart(crate::engine(&app).clone(), id).await
}

#[tauri::command]
pub fn extension_logs(id: String, app: AppHandle) -> Result<Vec<String>, String> {
    kode_engine::extensions::extension_logs(crate::engine(&app).clone(), id)
}
