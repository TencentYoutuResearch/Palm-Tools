//! Tauri command adapter; implementations live in kode-engine.
#[allow(unused_imports)]
use kode_core::{EndpointId, SessionId};
#[allow(unused_imports)]
use kode_engine::{
    cloud_sync::CloudSyncManager, memory::MemoryHandle, shell_pty::ShellPtyManager, shell_pty::*,
    specops::SpecOpsSession, state::AppState, workspace::*,
};
#[allow(unused_imports)]
use serde_json::Value;
#[allow(unused_imports)]
use std::sync::Arc;
#[allow(unused_imports)]
use tauri::{ipc::Channel, AppHandle};

#[tauri::command]
pub async fn spawn_shell(
    cwd: String,
    cols: u16,
    rows: u16,
    endpoint_id: Option<EndpointId>,
    term_theme: Option<String>,
    app: AppHandle,
) -> Result<u32, String> {
    kode_engine::shell_pty::spawn_shell(
        cwd,
        cols,
        rows,
        endpoint_id,
        term_theme,
        crate::engine(&app).require::<ShellPtyManager>()?,
        crate::engine(&app).require::<AppState>()?,
    )
    .await
}

#[tauri::command]
pub async fn write_shell(
    id: u32,
    bytes: Vec<u8>,
    endpoint_id: Option<EndpointId>,
    app: AppHandle,
) -> Result<(), String> {
    kode_engine::shell_pty::write_shell(
        id,
        bytes,
        endpoint_id,
        crate::engine(&app).require::<ShellPtyManager>()?,
        crate::engine(&app).require::<AppState>()?,
    )
    .await
}

#[tauri::command]
pub async fn resize_shell(
    id: u32,
    cols: u16,
    rows: u16,
    endpoint_id: Option<EndpointId>,
    app: AppHandle,
) -> Result<(), String> {
    kode_engine::shell_pty::resize_shell(
        id,
        cols,
        rows,
        endpoint_id,
        crate::engine(&app).require::<ShellPtyManager>()?,
        crate::engine(&app).require::<AppState>()?,
    )
    .await
}

#[tauri::command]
pub async fn kill_shell(
    id: u32,
    endpoint_id: Option<EndpointId>,
    app: AppHandle,
) -> Result<(), String> {
    kode_engine::shell_pty::kill_shell(
        id,
        endpoint_id,
        crate::engine(&app).require::<ShellPtyManager>()?,
        crate::engine(&app).require::<AppState>()?,
    )
    .await
}

#[tauri::command]
pub async fn subscribe_shell_bytes(
    id: u32,
    endpoint_id: Option<EndpointId>,
    on_bytes: Channel<Vec<u8>>,
    app: AppHandle,
) -> Result<(), String> {
    kode_engine::shell_pty::subscribe_shell_bytes(
        id,
        endpoint_id,
        kode_engine::host::Channel::new(move |value| {
            on_bytes.send(value).map_err(|e| e.to_string())
        }),
        crate::engine(&app).require::<ShellPtyManager>()?,
        crate::engine(&app).require::<AppState>()?,
    )
    .await
}

#[tauri::command]
pub fn unsubscribe_shell_bytes(
    id: u32,
    endpoint_id: Option<EndpointId>,
    app: AppHandle,
) -> Result<(), String> {
    kode_engine::shell_pty::unsubscribe_shell_bytes(
        id,
        endpoint_id,
        crate::engine(&app).require::<ShellPtyManager>()?,
    )
}

#[tauri::command]
pub fn get_shell_snapshot(id: u32, app: AppHandle) -> Result<Vec<u8>, String> {
    kode_engine::shell_pty::get_shell_snapshot(
        id,
        crate::engine(&app).require::<ShellPtyManager>()?,
    )
}
