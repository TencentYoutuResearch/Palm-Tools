//! Tauri command adapter; implementations live in kode-engine.
#[allow(unused_imports)]
use kode_core::{EndpointId, SessionId};
#[allow(unused_imports)]
use kode_engine::{
    cloud_sync::CloudSyncManager, memory::MemoryHandle, shared_services::*,
    shell_pty::ShellPtyManager, specops::SpecOpsSession, state::AppState, workspace::*,
};
#[allow(unused_imports)]
use serde_json::Value;
#[allow(unused_imports)]
use std::sync::Arc;
#[allow(unused_imports)]
use tauri::{ipc::Channel, AppHandle};

#[tauri::command]
pub async fn setup_shared_services(app: AppHandle) -> Result<Vec<Outcome>, String> {
    kode_engine::shared_services::setup_shared_services(
        crate::engine(&app).require::<kode_engine::state::AppState>()?,
    )
    .await
}
