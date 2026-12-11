//! Tauri command adapter; implementations live in kode-engine.
use kode_bridge::model_usage::ModelUsageSnapshot;
#[allow(unused_imports)]
use kode_core::{EndpointId, SessionId};
#[allow(unused_imports)]
use kode_engine::{
    cloud_sync::CloudSyncManager, memory::MemoryHandle, model_usage::*, shell_pty::ShellPtyManager,
    specops::SpecOpsSession, state::AppState, workspace::*,
};
#[allow(unused_imports)]
use serde_json::Value;
#[allow(unused_imports)]
use std::sync::Arc;
#[allow(unused_imports)]
use tauri::{ipc::Channel, AppHandle};

#[tauri::command]
pub async fn model_usage_snapshot(
    period: String,
    since_ms: Option<i64>,
    until_ms: Option<i64>,
    app: AppHandle,
) -> Result<ModelUsageSnapshot, String> {
    kode_engine::model_usage::model_usage_snapshot(
        period,
        since_ms,
        until_ms,
        crate::engine(&app).require::<AppState>()?,
    )
    .await
}

#[tauri::command]
pub async fn model_quota_snapshot(
    force: Option<bool>,
) -> Result<kode_bridge::quota_usage::BackendQuotaSnapshot, String> {
    kode_engine::model_usage::model_quota_snapshot(force).await
}
