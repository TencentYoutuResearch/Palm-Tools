//! Tauri command adapter; implementations live in kode-engine.
#[allow(unused_imports)]
use kode_core::{EndpointId, SessionId};
#[allow(unused_imports)]
use kode_engine::{
    backend_runtime::*, cloud_sync::CloudSyncManager, memory::MemoryHandle,
    shell_pty::ShellPtyManager, specops::SpecOpsSession, state::AppState, workspace::*,
};
#[allow(unused_imports)]
use serde_json::Value;
#[allow(unused_imports)]
use std::sync::Arc;
#[allow(unused_imports)]
use tauri::{ipc::Channel, AppHandle};

#[tauri::command]
pub async fn integration_action(action: String, payload: Option<Value>) -> Result<Value, String> {
    kode_engine::backend_runtime::integration_action(action, payload).await
}

#[tauri::command]
pub async fn list_bots() -> Result<Value, String> {
    kode_engine::backend_runtime::list_bots().await
}

#[tauri::command]
pub async fn mutate_bots(change: Value) -> Result<Value, String> {
    kode_engine::backend_runtime::mutate_bots(change).await
}

#[tauri::command]
pub async fn shared_runtime_sessions(live_only: Option<bool>, recovery_id: Option<String>) -> Result<Value, String> {
    kode_engine::backend_runtime::shared_runtime_sessions(live_only.unwrap_or(false), recovery_id.as_deref()).await
}

#[tauri::command]
pub async fn shared_runtime_runtimes() -> Result<Value, String> {
    kode_engine::backend_runtime::shared_runtime_runtimes().await
}

#[tauri::command]
pub async fn native_transcript_available(
    backend_key: String,
    session_id: String,
    cwd: String,
) -> Result<bool, String> {
    kode_engine::backend_runtime::native_transcript_available(backend_key, session_id, cwd).await
}

#[tauri::command]
pub async fn shared_runtime_request(
    runtime: String,
    kind: String,
    payload: Value,
) -> Result<Value, String> {
    kode_engine::backend_runtime::shared_runtime_request(runtime, kind, payload).await
}

#[tauri::command]
pub async fn shared_runtime_archive(id: u64) -> Result<Value, String> {
    kode_engine::backend_runtime::shared_runtime_archive(id).await
}

#[tauri::command]
pub async fn agent_hub_action(payload: Option<Value>) -> Result<Value, String> {
    kode_engine::backend_runtime::agent_hub_action(payload).await
}

#[tauri::command]
pub async fn shared_session_handoff(payload: Value) -> Result<Value, String> {
    kode_engine::backend_runtime::shared_session_handoff(payload).await
}
