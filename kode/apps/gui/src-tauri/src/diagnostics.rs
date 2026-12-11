//! Tauri command adapter; implementations live in kode-engine.
#[allow(unused_imports)]
use kode_core::{EndpointId, SessionId};
#[allow(unused_imports)]
use kode_engine::{
    cloud_sync::CloudSyncManager, diagnostics::*, memory::MemoryHandle, shell_pty::ShellPtyManager,
    specops::SpecOpsSession, state::AppState, workspace::*,
};
#[allow(unused_imports)]
use serde_json::Value;
#[allow(unused_imports)]
use std::sync::Arc;
#[allow(unused_imports)]
use tauri::{ipc::Channel, AppHandle};

#[tauri::command]
pub fn diag_log(lines: Vec<String>) -> () {
    kode_engine::diagnostics::diag_log(lines)
}

#[tauri::command]
pub async fn export_diagnostics(
    path: String,
    context: String,
    app: AppHandle,
) -> Result<usize, String> {
    kode_engine::diagnostics::export_diagnostics(crate::engine(&app).clone(), path, context).await
}
