//! Tauri command adapter; implementations live in kode-engine.
#[allow(unused_imports)]
use kode_core::{EndpointId, SessionId};
#[allow(unused_imports)]
use kode_engine::{
    cloud_sync::CloudSyncManager, memory::MemoryHandle, shell_pty::ShellPtyManager,
    specops::SpecOpsSession, state::AppState, workspace::*, workspace::*,
};
#[allow(unused_imports)]
use serde_json::Value;
#[allow(unused_imports)]
use std::sync::Arc;
#[allow(unused_imports)]
use tauri::{ipc::Channel, AppHandle};

#[tauri::command]
pub async fn workspace_snapshot(
    cwd: String,
    show_hidden: Option<bool>,
    commit_limit: Option<usize>,
) -> Result<WorkspaceSnapshot, String> {
    kode_engine::workspace::workspace_snapshot(cwd, show_hidden, commit_limit).await
}

#[tauri::command]
pub async fn workspace_list_dir(
    path: String,
    show_hidden: Option<bool>,
) -> Result<Vec<WorkspaceEntry>, String> {
    kode_engine::workspace::workspace_list_dir(path, show_hidden).await
}

#[tauri::command]
pub async fn workspace_preview_file(path: String) -> Result<FilePreview, String> {
    kode_engine::workspace::workspace_preview_file(path).await
}

#[tauri::command]
pub async fn workspace_git_diff(
    cwd: String,
    path: String,
    bucket: String,
) -> Result<GitDiffPreview, String> {
    kode_engine::workspace::workspace_git_diff(cwd, path, bucket).await
}

#[tauri::command]
pub async fn workspace_git_commit_diff(
    cwd: String,
    commit: String,
) -> Result<GitDiffPreview, String> {
    kode_engine::workspace::workspace_git_commit_diff(cwd, commit).await
}

#[tauri::command]
pub async fn workspace_git_commit_detail(
    cwd: String,
    commit: String,
) -> Result<GitCommitDetail, String> {
    kode_engine::workspace::workspace_git_commit_detail(cwd, commit).await
}

#[tauri::command]
pub async fn workspace_git_commit_file_diff(
    cwd: String,
    commit: String,
    path: String,
) -> Result<GitDiffPreview, String> {
    kode_engine::workspace::workspace_git_commit_file_diff(cwd, commit, path).await
}

#[tauri::command]
pub fn open_path(path: String) -> Result<(), String> {
    kode_engine::workspace::open_path(path)
}

#[tauri::command]
pub fn reveal_path(path: String) -> Result<(), String> {
    kode_engine::workspace::reveal_path(path)
}

#[tauri::command]
pub async fn workspace_search(
    cwd: String,
    query: String,
    show_hidden: Option<bool>,
) -> Result<Vec<WorkspaceEntry>, String> {
    kode_engine::workspace::workspace_search(cwd, query, show_hidden).await
}

#[tauri::command]
pub async fn workspace_edit(
    request: kode_core::workspace_files::FileEdit,
) -> Result<Vec<String>, String> {
    kode_engine::workspace::workspace_edit(request).await
}

#[tauri::command]
pub fn workspace_copy_text(text: String) -> Result<(), String> {
    kode_engine::workspace::workspace_copy_text(text)
}
