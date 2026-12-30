//! Tauri command adapter; implementations live in kode-engine.
#[allow(unused_imports)]
use kode_core::{EndpointId, SessionId};
#[allow(unused_imports)]
use kode_engine::{
    cloud_sync::CloudSyncManager, memory::MemoryHandle, plugins::*, shell_pty::ShellPtyManager,
    specops::SpecOpsSession, state::AppState, workspace::*,
};
#[allow(unused_imports)]
use serde_json::Value;
#[allow(unused_imports)]
use std::sync::Arc;
#[allow(unused_imports)]
use tauri::{ipc::Channel, AppHandle};

#[tauri::command]
pub async fn native_plugin_overview() -> Result<NativePluginOverview, String> {
    kode_engine::plugins::native_plugin_overview().await
}

#[tauri::command]
pub fn plugin_set_enabled(name: String, enabled: bool) -> Result<(), String> {
    kode_engine::plugins::plugin_set_enabled(name, enabled)
}

#[tauri::command]
pub fn plugin_create(name: String, description: String) -> Result<String, String> {
    kode_engine::plugins::plugin_create(name, description)
}

#[tauri::command]
pub async fn plugin_overview() -> Result<PluginOverview, String> {
    tauri::async_runtime::spawn_blocking(kode_engine::plugins::plugin_overview)
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub fn plugin_config_set(args: PluginConfigArgs) -> Result<(), String> {
    kode_engine::plugins::plugin_config_set(args)
}

#[tauri::command]
pub async fn plugin_sync_now() -> Result<PluginSyncReport, String> {
    kode_engine::plugins::plugin_sync_now().await
}
