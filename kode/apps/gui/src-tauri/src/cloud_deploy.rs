//! Tauri command adapter; implementations live in kode-engine.
#[allow(unused_imports)]
use kode_core::{EndpointId, SessionId};
#[allow(unused_imports)]
use kode_engine::{
    cloud_deploy::*, cloud_sync::CloudSyncManager, memory::MemoryHandle,
    shell_pty::ShellPtyManager, specops::SpecOpsSession, state::AppState, workspace::*,
};
#[allow(unused_imports)]
use serde_json::Value;
#[allow(unused_imports)]
use std::sync::Arc;
#[allow(unused_imports)]
use tauri::{ipc::Channel, AppHandle};

#[tauri::command]
pub async fn deploy_cloud_sync(
    req: CloudDeployReq,
    app: AppHandle,
) -> Result<CloudDeployResult, String> {
    kode_engine::cloud_deploy::deploy_cloud_sync(
        req,
        crate::engine(&app).require::<CloudSyncManager>()?,
        crate::engine(&app).clone(),
    )
    .await
}
