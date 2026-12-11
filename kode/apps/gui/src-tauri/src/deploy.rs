//! Tauri command adapter; implementations live in kode-engine.
#[allow(unused_imports)]
use kode_core::{EndpointId, SessionId};
#[allow(unused_imports)]
use kode_engine::{
    cloud_sync::CloudSyncManager, deploy::*, memory::MemoryHandle, shell_pty::ShellPtyManager,
    specops::SpecOpsSession, state::AppState, workspace::*,
};
#[allow(unused_imports)]
use serde_json::Value;
#[allow(unused_imports)]
use std::sync::Arc;
#[allow(unused_imports)]
use tauri::{ipc::Channel, AppHandle};

#[tauri::command]
pub async fn deploy_remote_bridge(req: DeployReq, app: AppHandle) -> Result<DeployResult, String> {
    kode_engine::deploy::deploy_remote_bridge(req, crate::engine(&app).clone()).await
}

#[tauri::command]
pub async fn cancel_remote_deploy(job_id: String) -> Result<Value, String> {
    kode_engine::deploy::cancel_remote_deploy(job_id).await
}
