//! Tauri command adapter; implementations live in kode-engine.
use kode_bridge::{model_usage::ModelUsageSnapshot, quota_usage::BackendQuotaSnapshot};
use std::collections::HashMap;
use tauri::AppHandle;

#[tauri::command]
pub async fn model_usage_snapshot(
    period: String,
    since_ms: Option<i64>,
    until_ms: Option<i64>,
    app: AppHandle,
) -> Result<ModelUsageSnapshot, String> {
    kode_engine::model_usage::model_usage_snapshot(&crate::engine(&app), period, since_ms, until_ms)
        .await
}

#[tauri::command]
pub async fn model_quota_snapshot(
    force: Option<bool>,
    app: AppHandle,
) -> Result<BackendQuotaSnapshot, String> {
    kode_engine::model_usage::model_quota_snapshot(&crate::engine(&app), force).await
}

#[tauri::command]
pub async fn model_usage_agent_avatars() -> HashMap<String, String> {
    kode_engine::model_usage::model_usage_agent_avatars().await
}
