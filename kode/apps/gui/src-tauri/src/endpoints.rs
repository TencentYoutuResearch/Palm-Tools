//! Tauri command adapter; implementations live in kode-engine.
#[allow(unused_imports)]
use kode_core::{EndpointId, SessionId};
#[allow(unused_imports)]
use kode_engine::{
    cloud_sync::CloudSyncManager, endpoints::*, memory::MemoryHandle, shell_pty::ShellPtyManager,
    specops::SpecOpsSession, state::AppState, workspace::*,
};
#[allow(unused_imports)]
use serde_json::Value;
#[allow(unused_imports)]
use std::sync::Arc;
#[allow(unused_imports)]
use tauri::{ipc::Channel, AppHandle};

#[tauri::command]
pub async fn endpoint_list(app: AppHandle) -> Result<Vec<EndpointSummary>, String> {
    kode_engine::endpoints::endpoint_list(crate::engine(&app).require::<AppState>()?).await
}

#[tauri::command]
pub async fn endpoint_test_connection(
    base_url: String,
    token: String,
    ssh_host: Option<String>,
    ssh_port: Option<u16>,
    ssh_remote_port: Option<u16>,
) -> EndpointTestResult {
    kode_engine::endpoints::endpoint_test_connection(
        base_url,
        token,
        ssh_host,
        ssh_port,
        ssh_remote_port,
    )
    .await
}

#[tauri::command]
pub async fn endpoint_add(req: EndpointAddReq, app: AppHandle) -> Result<EndpointSummary, String> {
    kode_engine::endpoints::endpoint_add(req, crate::engine(&app).require::<AppState>()?).await
}

#[tauri::command]
pub async fn endpoint_remove(id: String, app: AppHandle) -> Result<(), String> {
    kode_engine::endpoints::endpoint_remove(id, crate::engine(&app).require::<AppState>()?).await
}

#[tauri::command]
pub async fn endpoint_update_display_name(id: String, display_name: String) -> Result<(), String> {
    kode_engine::endpoints::endpoint_update_display_name(id, display_name).await
}

#[tauri::command]
pub async fn endpoint_update_attachment_dir(
    id: String,
    attachment_dir: String,
) -> Result<(), String> {
    kode_engine::endpoints::endpoint_update_attachment_dir(id, attachment_dir).await
}

#[tauri::command]
pub async fn endpoint_get_remote_backends(
    id: String,
    app: AppHandle,
) -> Result<Vec<RemoteBackendInfo>, String> {
    kode_engine::endpoints::endpoint_get_remote_backends(
        id,
        crate::engine(&app).require::<AppState>()?,
    )
    .await
}

#[tauri::command]
pub async fn endpoint_discover_backend_models(
    id: String,
    backend_key: String,
    app: AppHandle,
) -> Result<kode_bridge::model_discovery::ModelDiscoveryResult, String> {
    kode_engine::endpoints::endpoint_discover_backend_models(
        id,
        backend_key,
        crate::engine(&app).require::<AppState>()?,
    )
    .await
}

#[tauri::command]
pub async fn endpoint_fs_list(
    id: String,
    path: String,
    show_hidden: Option<bool>,
    app: AppHandle,
) -> Result<RemoteFsListing, String> {
    kode_engine::endpoints::endpoint_fs_list(
        id,
        path,
        show_hidden,
        crate::engine(&app).require::<AppState>()?,
    )
    .await
}

#[tauri::command]
pub async fn endpoint_list_sessions_for_cwd(
    id: String,
    backend_key: String,
    cwd: String,
    offset: Option<usize>,
    limit: Option<usize>,
    app: AppHandle,
) -> Result<kode_engine::commands::SessionPage, String> {
    kode_engine::endpoints::endpoint_list_sessions_for_cwd(
        id,
        backend_key,
        cwd,
        offset,
        limit,
        crate::engine(&app).require::<AppState>()?,
    )
    .await
}

#[tauri::command]
pub async fn endpoint_workspace_snapshot(
    id: String,
    cwd: String,
    show_hidden: Option<bool>,
    commit_limit: Option<usize>,
    app: AppHandle,
) -> Result<WorkspaceSnapshot, String> {
    kode_engine::endpoints::endpoint_workspace_snapshot(
        id,
        cwd,
        show_hidden,
        commit_limit,
        crate::engine(&app).require::<AppState>()?,
    )
    .await
}

#[tauri::command]
pub async fn endpoint_workspace_list_dir(
    id: String,
    path: String,
    show_hidden: Option<bool>,
    app: AppHandle,
) -> Result<Vec<WorkspaceEntry>, String> {
    kode_engine::endpoints::endpoint_workspace_list_dir(
        id,
        path,
        show_hidden,
        crate::engine(&app).require::<AppState>()?,
    )
    .await
}

#[tauri::command]
pub async fn endpoint_workspace_preview_file(
    id: String,
    path: String,
    app: AppHandle,
) -> Result<FilePreview, String> {
    kode_engine::endpoints::endpoint_workspace_preview_file(
        id,
        path,
        crate::engine(&app).require::<AppState>()?,
    )
    .await
}

#[tauri::command]
pub async fn endpoint_workspace_git_diff(
    id: String,
    cwd: String,
    path: String,
    bucket: String,
    app: AppHandle,
) -> Result<GitDiffPreview, String> {
    kode_engine::endpoints::endpoint_workspace_git_diff(
        id,
        cwd,
        path,
        bucket,
        crate::engine(&app).require::<AppState>()?,
    )
    .await
}

#[tauri::command]
pub async fn endpoint_workspace_git_commit_diff(
    id: String,
    cwd: String,
    commit: String,
    app: AppHandle,
) -> Result<GitDiffPreview, String> {
    kode_engine::endpoints::endpoint_workspace_git_commit_diff(
        id,
        cwd,
        commit,
        crate::engine(&app).require::<AppState>()?,
    )
    .await
}

#[tauri::command]
pub async fn endpoint_workspace_git_commit_detail(
    id: String,
    cwd: String,
    commit: String,
    app: AppHandle,
) -> Result<GitCommitDetail, String> {
    kode_engine::endpoints::endpoint_workspace_git_commit_detail(
        id,
        cwd,
        commit,
        crate::engine(&app).require::<AppState>()?,
    )
    .await
}

#[tauri::command]
pub async fn endpoint_workspace_git_commit_file_diff(
    id: String,
    cwd: String,
    commit: String,
    path: String,
    app: AppHandle,
) -> Result<GitDiffPreview, String> {
    kode_engine::endpoints::endpoint_workspace_git_commit_file_diff(
        id,
        cwd,
        commit,
        path,
        crate::engine(&app).require::<AppState>()?,
    )
    .await
}

#[tauri::command]
pub async fn endpoint_workspace_edit(
    id: String,
    request: kode_core::workspace_files::FileEdit,
    app: AppHandle,
) -> Result<Vec<String>, String> {
    kode_engine::endpoints::endpoint_workspace_edit(
        id,
        request,
        crate::engine(&app).require::<AppState>()?,
    )
    .await
}
