//! Tauri command adapter; implementations live in kode-engine.
#[allow(unused_imports)]
use kode_core::{EndpointId, SessionId};
#[allow(unused_imports)]
use kode_engine::{
    cloud_sync::CloudSyncManager, memory::MemoryHandle, memory::*, shell_pty::ShellPtyManager,
    specops::SpecOpsSession, state::AppState, workspace::*,
};
#[allow(unused_imports)]
use serde_json::Value;
#[allow(unused_imports)]
use std::sync::Arc;
#[allow(unused_imports)]
use tauri::{ipc::Channel, AppHandle};

#[tauri::command]
pub async fn memory_list_pending(app: AppHandle) -> Result<Vec<PendingDto>, String> {
    kode_engine::memory::memory_list_pending(crate::engine(&app).require::<Arc<MemoryHandle>>()?)
        .await
}

#[tauri::command]
pub async fn memory_stats(app: AppHandle) -> Result<MemoryStats, String> {
    kode_engine::memory::memory_stats(crate::engine(&app).require::<Arc<MemoryHandle>>()?).await
}

#[tauri::command]
pub async fn memory_review(
    id: String,
    verdict: VerdictDto,
    app: AppHandle,
) -> Result<ReviewResult, String> {
    kode_engine::memory::memory_review(
        crate::engine(&app).require::<Arc<MemoryHandle>>()?,
        crate::engine(&app).clone(),
        id,
        verdict,
    )
    .await
}

#[tauri::command]
pub async fn memory_read_fact(id: String, app: AppHandle) -> Result<FactDto, String> {
    kode_engine::memory::memory_read_fact(crate::engine(&app).require::<Arc<MemoryHandle>>()?, id)
        .await
}

#[tauri::command]
pub async fn memory_propose(args: ProposeArgs, app: AppHandle) -> Result<String, String> {
    kode_engine::memory::memory_propose(
        crate::engine(&app).require::<Arc<MemoryHandle>>()?,
        crate::engine(&app).clone(),
        args,
    )
    .await
}

#[tauri::command]
pub async fn memory_search(args: SearchArgs, app: AppHandle) -> Result<Vec<SearchHitDto>, String> {
    kode_engine::memory::memory_search(crate::engine(&app).require::<Arc<MemoryHandle>>()?, args)
        .await
}

#[tauri::command]
pub async fn memory_read_with_backlinks(
    id: String,
    app: AppHandle,
) -> Result<FactWithBacklinksDto, String> {
    kode_engine::memory::memory_read_with_backlinks(
        crate::engine(&app).require::<Arc<MemoryHandle>>()?,
        id,
    )
    .await
}

#[tauri::command]
pub async fn memory_deprecate(id: String, reason: String, app: AppHandle) -> Result<(), String> {
    kode_engine::memory::memory_deprecate(
        crate::engine(&app).require::<Arc<MemoryHandle>>()?,
        id,
        reason,
    )
    .await
}

#[tauri::command]
pub async fn memory_update_scope(id: String, scope: String, app: AppHandle) -> Result<(), String> {
    kode_engine::memory::memory_update_scope(
        crate::engine(&app).require::<Arc<MemoryHandle>>()?,
        id,
        scope,
    )
    .await
}

#[tauri::command]
pub async fn memory_update_relations(
    id: String,
    related: Vec<String>,
    contradicts: Vec<String>,
    app: AppHandle,
) -> Result<(), String> {
    kode_engine::memory::memory_update_relations(
        crate::engine(&app).require::<Arc<MemoryHandle>>()?,
        id,
        related,
        contradicts,
    )
    .await
}

#[tauri::command]
pub async fn memory_verify_fact(id: String, app: AppHandle) -> Result<(), String> {
    kode_engine::memory::memory_verify_fact(crate::engine(&app).require::<Arc<MemoryHandle>>()?, id)
        .await
}

#[tauri::command]
pub async fn memory_bump_recall(
    id: String,
    query: Option<String>,
    app: AppHandle,
) -> Result<(), String> {
    kode_engine::memory::memory_bump_recall(
        crate::engine(&app).require::<Arc<MemoryHandle>>()?,
        id,
        query,
    )
    .await
}

#[tauri::command]
pub async fn memory_record_relation_followed(
    from_id: String,
    to_id: String,
    app: AppHandle,
) -> Result<(), String> {
    kode_engine::memory::memory_record_relation_followed(
        crate::engine(&app).require::<Arc<MemoryHandle>>()?,
        from_id,
        to_id,
    )
    .await
}

#[tauri::command]
pub async fn memory_list_recent(
    scope: Option<String>,
    since_hours: Option<u64>,
    limit: Option<usize>,
    app: AppHandle,
) -> Result<Vec<SearchHitDto>, String> {
    kode_engine::memory::memory_list_recent(
        crate::engine(&app).require::<Arc<MemoryHandle>>()?,
        scope,
        since_hours,
        limit,
    )
    .await
}

#[tauri::command]
pub async fn memory_list_scopes(app: AppHandle) -> Result<Vec<String>, String> {
    kode_engine::memory::memory_list_scopes(crate::engine(&app).require::<Arc<MemoryHandle>>()?)
        .await
}

#[tauri::command]
pub async fn memory_metrics_summary(app: AppHandle) -> Result<MetricsSummaryDto, String> {
    kode_engine::memory::memory_metrics_summary(crate::engine(&app).require::<Arc<MemoryHandle>>()?)
        .await
}

#[tauri::command]
pub async fn memory_sync_config(app: AppHandle) -> Result<serde_json::Value, String> {
    kode_engine::memory::memory_sync_config(crate::engine(&app).require::<Arc<MemoryHandle>>()?)
        .await
}

#[tauri::command]
pub async fn memory_sync_config_set(args: SyncConfigArgs, app: AppHandle) -> Result<(), String> {
    kode_engine::memory::memory_sync_config_set(
        crate::engine(&app).require::<Arc<MemoryHandle>>()?,
        args,
    )
    .await
}

#[tauri::command]
pub async fn memory_sync_now(
    args: SyncNowArgs,
    app: AppHandle,
) -> Result<serde_json::Value, String> {
    kode_engine::memory::memory_sync_now(crate::engine(&app).require::<Arc<MemoryHandle>>()?, args)
        .await
}

#[tauri::command]
pub async fn memory_list_pending_remote(endpoint_id: String) -> Result<Vec<PendingDto>, String> {
    kode_engine::memory::memory_list_pending_remote(endpoint_id).await
}

#[tauri::command]
pub async fn memory_review_remote(
    endpoint_id: String,
    id: String,
    verdict: VerdictDto,
) -> Result<ReviewResult, String> {
    kode_engine::memory::memory_review_remote(endpoint_id, id, verdict).await
}

#[tauri::command]
pub async fn memory_search_remote(
    endpoint_id: String,
    query: String,
    scope: Option<String>,
    top_k: Option<usize>,
) -> Result<Vec<serde_json::Value>, String> {
    kode_engine::memory::memory_search_remote(endpoint_id, query, scope, top_k).await
}

#[tauri::command]
pub async fn memory_list_recent_remote(
    endpoint_id: String,
    scope: Option<String>,
    limit: Option<usize>,
) -> Result<Vec<serde_json::Value>, String> {
    kode_engine::memory::memory_list_recent_remote(endpoint_id, scope, limit).await
}
