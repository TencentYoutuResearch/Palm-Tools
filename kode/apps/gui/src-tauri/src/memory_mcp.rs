//! Tauri command adapter; implementations live in kode-engine.
#[allow(unused_imports)]
use kode_core::{EndpointId, SessionId};
#[allow(unused_imports)]
use kode_engine::{
    cloud_sync::CloudSyncManager, memory::MemoryHandle, memory_mcp::*, shell_pty::ShellPtyManager,
    specops::SpecOpsSession, state::AppState, workspace::*,
};
#[allow(unused_imports)]
use serde_json::Value;
#[allow(unused_imports)]
use std::sync::Arc;
#[allow(unused_imports)]
use tauri::{ipc::Channel, AppHandle};

#[tauri::command]
pub fn memory_mcp_check(app: AppHandle) -> Result<CheckResult, String> {
    kode_engine::memory_mcp::memory_mcp_check(crate::engine(&app).require::<AppState>()?)
}

#[tauri::command]
pub fn memory_mcp_setup_backend(backend_key: String, app: AppHandle) -> Result<(), String> {
    kode_engine::memory_mcp::memory_mcp_setup_backend(
        backend_key,
        crate::engine(&app).clone(),
        crate::engine(&app).require::<AppState>()?,
    )
}

#[tauri::command]
pub fn memory_mcp_setup_codebuddy(app: AppHandle) -> Result<(), String> {
    kode_engine::memory_mcp::memory_mcp_setup_codebuddy(
        crate::engine(&app).clone(),
        crate::engine(&app).require::<AppState>()?,
    )
}

#[tauri::command]
pub fn memory_mcp_setup_claude_internal(app: AppHandle) -> Result<(), String> {
    kode_engine::memory_mcp::memory_mcp_setup_claude_internal(
        crate::engine(&app).clone(),
        crate::engine(&app).require::<AppState>()?,
    )
}

#[tauri::command]
pub fn memory_mcp_dismiss_prompt(app: AppHandle) -> Result<(), String> {
    kode_engine::memory_mcp::memory_mcp_dismiss_prompt(crate::engine(&app).require::<AppState>()?)
}

#[tauri::command]
pub fn memory_prompt_status() -> Result<PromptStatus, String> {
    kode_engine::memory_mcp::memory_prompt_status()
}

#[tauri::command]
pub fn memory_prompt_set_enabled(enabled: bool, app: AppHandle) -> Result<(), String> {
    kode_engine::memory_mcp::memory_prompt_set_enabled(
        enabled,
        crate::engine(&app).require::<AppState>()?,
    )
}
