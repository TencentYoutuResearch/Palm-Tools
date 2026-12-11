//! Tauri command adapter; implementations live in kode-engine.
#[allow(unused_imports)]
use kode_core::{EndpointId, SessionId};
#[allow(unused_imports)]
use kode_engine::{
    attachments::*, cloud_sync::CloudSyncManager, memory::MemoryHandle, shell_pty::ShellPtyManager,
    specops::SpecOpsSession, state::AppState, workspace::*,
};
#[allow(unused_imports)]
use serde_json::Value;
#[allow(unused_imports)]
use std::sync::Arc;
#[allow(unused_imports)]
use tauri::{ipc::Channel, AppHandle};

#[tauri::command]
pub async fn upload_remote_attachments(
    endpoint_id: String,
    paths: Vec<String>,
) -> Result<Vec<String>, String> {
    kode_engine::attachments::upload_remote_attachments(endpoint_id, paths).await
}

#[tauri::command]
pub async fn paste_remote_clipboard(
    endpoint_id: String,
    on_upload_started: Channel<()>,
) -> Result<RemoteClipboardPayload, String> {
    kode_engine::attachments::paste_remote_clipboard(
        endpoint_id,
        kode_engine::host::Channel::new(move |value| {
            on_upload_started.send(value).map_err(|e| e.to_string())
        }),
    )
    .await
}
