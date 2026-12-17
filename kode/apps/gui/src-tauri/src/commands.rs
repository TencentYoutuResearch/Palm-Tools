//! Tauri command adapter; implementations live in kode-engine.
#[allow(unused_imports)]
use kode_core::{EndpointId, SessionId};
#[allow(unused_imports)]
use kode_engine::{
    cloud_sync::CloudSyncManager, commands::*, memory::MemoryHandle, shell_pty::ShellPtyManager,
    specops::SpecOpsSession, state::AppState, workspace::*,
};
#[allow(unused_imports)]
use serde_json::Value;
#[allow(unused_imports)]
use std::sync::Arc;
use std::time::Duration;
#[allow(unused_imports)]
use tauri::{ipc::Channel, AppHandle};
/// 把 kode 主窗口拉到最前并聚焦。
///
/// SpecOps 窗口里点 "Open in kode" 时,主窗口可能被 SpecOps 窗口遮挡或最小化。
/// 在 macOS 上,webview 层的 `setFocus()` 对被遮挡的同 app 窗口经常不生效,
/// 因此从 Rust 侧用窗口级 `unminimize + show + set_focus` 可靠置前。
pub(crate) fn restore_main_window(app: &tauri::AppHandle) -> Result<(), String> {
    use tauri::Manager;
    let win = app
        .get_window("main")
        .ok_or_else(|| "main window not found".to_string())?;
    let _ = win.unminimize();
    let _ = win.show();
    win.set_focus()
        .map_err(|e| format!("set_focus failed: {e}"))?;
    Ok(())
}

/// 把 main 窗口带回来:还在就还原并聚焦;已被关闭(只在 macOS 发生,关最后一个
/// 窗口不退出 Kode)则按 `tauri.conf.json` 里的配置重建,并重建随它一起关掉的
/// model monitor。点 Dock 图标、重复启动应用都走这里。
pub(crate) fn ensure_main_window(app: &tauri::AppHandle) -> Result<(), String> {
    use tauri::Manager;
    if app.get_window("main").is_some() {
        return restore_main_window(app);
    }
    let config = app
        .config()
        .app
        .windows
        .iter()
        .find(|window| window.label == "main")
        .cloned()
        .ok_or_else(|| "main window is not configured".to_string())?;
    tauri::WebviewWindowBuilder::from_config(app, &config)
        .map_err(|error| format!("rebuild main window: {error}"))?
        .build()
        .map_err(|error| format!("rebuild main window failed: {error}"))?;
    #[cfg(windows)]
    if let Some(window) = app.get_window("main") {
        window
            .set_decorations(false)
            .map_err(|error| format!("hide main window decorations: {error}"))?;
    }
    if let Err(error) = crate::model_monitor::create_model_monitor(app) {
        tracing::warn!(%error, "model monitor window unavailable");
    }
    restore_main_window(app)
}

#[tauri::command]
pub async fn focus_main_window(app: tauri::AppHandle) -> Result<(), String> {
    restore_main_window(&app)
}

/// Hide the main window and keep Kode running.
///
/// Must look up `"main"` with `get_window`, not `get_webview_window`: once an
/// extension view (such as `dsh`) attaches a child webview to `"main"`,
/// Tauri's `Window::is_webview_window()` becomes `false` and
/// `get_webview_window("main")` returns `None`.
pub(crate) fn hide_main_window_handle(app: &tauri::AppHandle) -> Result<(), String> {
    use tauri::Manager;
    let window = app
        .get_window("main")
        .ok_or_else(|| "main window not found".to_string())?;
    #[cfg(target_os = "macos")]
    if window.is_fullscreen().unwrap_or(false) {
        let _ = window.set_fullscreen(false);
        let win = window.clone();
        tauri::async_runtime::spawn(async move {
            for _ in 0..40 {
                tokio::time::sleep(Duration::from_millis(25)).await;
                if !win.is_fullscreen().unwrap_or(false) {
                    break;
                }
            }
            let visible = win.hide().and_then(|_| win.is_visible());
            tracing::info!(
                target: "window",
                visible = ?visible,
                "main window exited fullscreen and hid"
            );
        });
        return Ok(());
    }
    let visible = window
        .hide()
        .map_err(|error| format!("hide main window failed: {error}"))
        .and_then(|_| {
            window
                .is_visible()
                .map_err(|error| format!("check main window visibility failed: {error}"))
        })?;
    tracing::info!(target: "window", visible, "main window hidden, not destroyed");
    Ok(())
}

/// Hide the main window and keep Kode running. On macOS the page sends
/// `Cmd+W` here itself: the key must work whether or not the webview passes
/// an unhandled key equivalent on to the native Close Window item.
#[tauri::command]
pub fn hide_main_window(app: tauri::AppHandle) -> Result<(), String> {
    hide_main_window_handle(&app)
}

#[tauri::command]
pub async fn open_specops_window(
    app: tauri::AppHandle,
    session: kode_engine::specops::SpecOpsSession,
    theme: String,
    locale: String,
) -> Result<(), String> {
    kode_engine::commands::validate_locale_mode(&locale)?;
    let label = format!(
        "specops-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0)
    );
    if session.token.len() < 32 {
        return Err("invalid SpecOps session token".into());
    }
    let mut url = session
        .origin
        .parse::<url::Url>()
        .map_err(|e| format!("invalid SpecOps URL: {e}"))?;
    if url.scheme() != "http"
        || url.host_str() != Some("127.0.0.1")
        || url.port().is_none()
        || url.path() != "/"
    {
        return Err("SpecOps window only accepts a loopback HTTP origin".into());
    }
    let allowed_origin = url.origin().ascii_serialization();
    url.set_fragment(Some(&format!(
        "token={}&theme={}&locale={}",
        session.token, theme, locale
    )));
    // The SpecOps console renders its own drag strip (Rail `.rail-top` with
    // `data-tauri-drag-region`). Tauri injects drag.js into this frame even for
    // an external URL, so mousedown on that strip calls
    // `plugin:window|start_dragging` over IPC. But the console is loaded from a
    // REMOTE (loopback HTTP) origin, so those window commands are ACL-denied
    // unless the origin is whitelisted — see capabilities/specops.json, which
    // grants start-dragging/toggle-maximize to `http://127.0.0.1:*` for
    // `specops-*` windows. Without that capability the drag strip does nothing.
    let builder = tauri::WebviewWindowBuilder::new(&app, &label, tauri::WebviewUrl::External(url))
        .title("")
        .inner_size(1200.0, 800.0);
    #[cfg(target_os = "macos")]
    let builder = builder.hidden_title(true);
    #[cfg(target_os = "macos")]
    let builder = builder.title_bar_style(tauri::TitleBarStyle::Overlay);
    builder
        .on_navigation(move |candidate| candidate.origin().ascii_serialization() == allowed_origin)
        .build()
        .map_err(|e| format!("create specops window failed: {e}"))?;
    Ok(())
}

#[tauri::command]
pub async fn fetch_remote_device_image(
    device_id: Option<String>,
    image_id: String,
    app: AppHandle,
) -> Result<serde_json::Value, String> {
    kode_engine::commands::fetch_remote_device_image(
        device_id,
        image_id,
        crate::engine(&app).require::<kode_bridge::cloud_sync::CloudSyncManager>()?,
    )
    .await
}

#[tauri::command]
pub async fn specops_open(workspace: String, app: AppHandle) -> Result<SpecOpsSession, String> {
    kode_engine::commands::specops_open(workspace, crate::engine(&app).require::<AppState>()?).await
}

#[tauri::command]
pub async fn specops_init_git_workspace(workspace: String) -> Result<(), String> {
    kode_engine::commands::specops_init_git_workspace(workspace).await
}

#[tauri::command]
pub async fn get_session_cursor(
    session_id: String,
    app: AppHandle,
) -> Result<Option<kode_protocol::CursorState>, String> {
    kode_engine::commands::get_session_cursor(
        session_id,
        crate::engine(&app).require::<AppState>()?,
    )
    .await
}

#[tauri::command]
pub async fn advance_session_cursor(
    session_id: String,
    seen: Option<u64>,
    noted: Option<u64>,
    app: AppHandle,
) -> Result<Option<kode_protocol::CursorState>, String> {
    kode_engine::commands::advance_session_cursor(
        session_id,
        seen,
        noted,
        crate::engine(&app).require::<AppState>()?,
    )
    .await
}

#[tauri::command]
pub async fn specops_close(workspace: String, app: AppHandle) -> Result<(), String> {
    kode_engine::commands::specops_close(workspace, crate::engine(&app).require::<AppState>()?)
        .await
}

#[tauri::command]
pub fn get_avatar_generation_prompt(
    locale: Option<String>,
) -> Result<AvatarGenerationPrompt, String> {
    kode_engine::commands::get_avatar_generation_prompt(locale)
}

#[tauri::command]
pub fn list_avatar_library() -> AvatarLibrary {
    kode_engine::commands::list_avatar_library()
}

#[tauri::command]
pub async fn list_backends(app: AppHandle) -> Result<Vec<BackendInfo>, String> {
    kode_engine::commands::list_backends(crate::engine(&app).require::<AppState>()?).await
}

#[tauri::command]
pub async fn discover_backend_models(
    backend_key: String,
    force: Option<bool>,
    app: AppHandle,
) -> Result<kode_bridge::model_discovery::ModelDiscoveryResult, String> {
    kode_engine::commands::discover_backend_models(
        backend_key,
        force,
        crate::engine(&app).require::<AppState>()?,
    )
    .await
}

#[tauri::command]
pub async fn list_all_backends(app: AppHandle) -> Result<Vec<BackendListItem>, String> {
    kode_engine::commands::list_all_backends(crate::engine(&app).require::<AppState>()?).await
}

#[tauri::command]
pub async fn spawn_session(
    backend_key: String,
    cols: Option<u16>,
    rows: Option<u16>,
    cwd: Option<String>,
    resume_session_id: Option<String>,
    permission_mode: Option<String>,
    model: Option<String>,
    endpoint_id: Option<EndpointId>,
    term_theme: Option<String>,
    transport_kind: Option<String>,
    system_prompt: Option<String>,
    auto_name: Option<bool>,
    app: AppHandle,
) -> Result<SpawnedSession, String> {
    kode_engine::commands::spawn_session(
        backend_key,
        cols,
        rows,
        cwd,
        resume_session_id,
        permission_mode,
        model,
        endpoint_id,
        term_theme,
        transport_kind,
        system_prompt,
        auto_name,
        crate::engine(&app).require::<Arc<MemoryHandle>>()?,
        crate::engine(&app).require::<AppState>()?,
    )
    .await
}

#[tauri::command]
pub async fn subscribe_session_bytes(
    id: SessionId,
    on_bytes: Channel<Vec<u8>>,
    subscription_id: String,
    app: AppHandle,
) -> Result<Vec<u8>, String> {
    kode_engine::commands::subscribe_session_bytes(
        id,
        kode_engine::host::Channel::new(move |value| {
            on_bytes.send(value).map_err(|e| e.to_string())
        }),
        subscription_id,
        crate::engine(&app).require::<AppState>()?,
    )
    .await
}

#[tauri::command]
pub async fn unsubscribe_session_bytes(
    id: SessionId,
    subscription_id: String,
    app: AppHandle,
) -> Result<(), String> {
    kode_engine::commands::unsubscribe_session_bytes(
        id,
        subscription_id,
        crate::engine(&app).require::<AppState>()?,
    )
    .await
}

#[tauri::command]
pub fn write_input(id: SessionId, bytes: Vec<u8>, app: AppHandle) -> Result<(), String> {
    kode_engine::commands::write_input(id, bytes, crate::engine(&app).require::<AppState>()?)
}

#[tauri::command]
pub async fn write_input_remote(
    id: SessionId,
    bytes: Vec<u8>,
    endpoint_id: EndpointId,
    app: AppHandle,
) -> Result<(), String> {
    kode_engine::commands::write_input_remote(
        id,
        bytes,
        endpoint_id,
        crate::engine(&app).require::<AppState>()?,
    )
    .await
}

#[tauri::command]
pub async fn resize_session(
    id: SessionId,
    cols: u16,
    rows: u16,
    endpoint_id: Option<EndpointId>,
    app: AppHandle,
) -> Result<(), String> {
    kode_engine::commands::resize_session(
        id,
        cols,
        rows,
        endpoint_id,
        crate::engine(&app).require::<AppState>()?,
    )
    .await
}

#[tauri::command]
pub async fn kill_session(
    id: SessionId,
    endpoint_id: Option<EndpointId>,
    app: AppHandle,
) -> Result<(), String> {
    kode_engine::commands::kill_session(id, endpoint_id, crate::engine(&app).require::<AppState>()?)
        .await
}

#[tauri::command]
pub async fn set_title(
    id: SessionId,
    title: String,
    endpoint_id: Option<EndpointId>,
    app: AppHandle,
) -> Result<(), String> {
    kode_engine::commands::set_title(
        id,
        title,
        endpoint_id,
        crate::engine(&app).require::<AppState>()?,
    )
    .await
}

#[tauri::command]
pub async fn get_screen_snapshot(id: SessionId, app: AppHandle) -> Result<String, String> {
    kode_engine::commands::get_screen_snapshot(id, crate::engine(&app).require::<AppState>()?).await
}

#[tauri::command]
pub async fn get_persisted_tabs() -> Vec<PersistedTabDto> {
    kode_engine::commands::get_persisted_tabs().await
}

#[tauri::command]
pub fn save_tabs(tabs: Vec<PersistedTabDto>, app: AppHandle) -> Result<(), String> {
    kode_engine::commands::save_tabs(tabs, crate::engine(&app).require::<AppState>()?)
}

#[tauri::command]
pub async fn acp_session_action(
    id: SessionId,
    action: String,
    payload: serde_json::Value,
    app: AppHandle,
) -> Result<serde_json::Value, String> {
    kode_engine::commands::acp_session_action(
        id,
        action,
        payload,
        crate::engine(&app).require::<AppState>()?,
    )
    .await
}

#[tauri::command]
pub fn get_theme() -> String {
    kode_engine::commands::get_theme()
}

#[tauri::command]
pub fn get_session_view() -> String {
    kode_engine::commands::get_session_view()
}

#[tauri::command]
pub fn get_startup_mode() -> &'static str {
    kode_engine::commands::get_startup_mode()
}

#[tauri::command]
pub fn set_session_view(mode: String, app: AppHandle) -> Result<(), String> {
    kode_engine::commands::set_session_view(mode, crate::engine(&app).require::<AppState>()?)
}

#[tauri::command]
pub fn get_locale() -> String {
    kode_engine::commands::get_locale()
}

#[tauri::command]
pub fn set_locale(locale: String, app: AppHandle) -> Result<(), String> {
    kode_engine::commands::set_locale(
        crate::engine(&app).clone(),
        locale,
        crate::engine(&app).require::<AppState>()?,
    )
}

#[tauri::command]
pub fn set_theme(theme: String, app: AppHandle) -> Result<(), String> {
    kode_engine::commands::set_theme(
        crate::engine(&app).clone(),
        theme,
        crate::engine(&app).require::<AppState>()?,
    )
}

#[tauri::command]
pub fn memory_browse_state_get(
    app: AppHandle,
) -> Result<Option<kode_engine::persistence::MemoryBrowseState>, String> {
    kode_engine::commands::memory_browse_state_get(crate::engine(&app).require::<AppState>()?)
}

#[tauri::command]
pub fn memory_browse_state_set(
    next: kode_engine::persistence::MemoryBrowseState,
    app: AppHandle,
) -> Result<(), String> {
    kode_engine::commands::memory_browse_state_set(next, crate::engine(&app).require::<AppState>()?)
}

#[tauri::command]
pub fn get_pairing_payload(app: AppHandle) -> Result<PairingPayload, String> {
    Ok(kode_engine::commands::get_pairing_payload(
        crate::engine(&app).require::<AppState>()?,
    ))
}

#[tauri::command]
pub fn get_paths_config(app: AppHandle) -> Result<PathsConfig, String> {
    Ok(kode_engine::commands::get_paths_config(
        crate::engine(&app).require::<AppState>()?,
    ))
}

#[tauri::command]
pub fn set_session_cwd(path: String, app: AppHandle) -> Result<PathsConfig, String> {
    kode_engine::commands::set_session_cwd(path, crate::engine(&app).require::<AppState>()?)
}

#[tauri::command]
pub fn set_config_path(path: String, app: AppHandle) -> Result<PathsConfig, String> {
    kode_engine::commands::set_config_path(path, crate::engine(&app).require::<AppState>()?)
}

#[tauri::command]
pub fn get_home_dir() -> String {
    kode_engine::commands::get_home_dir()
}

#[tauri::command]
pub async fn cwd_history_get(bucket: String) -> Result<Vec<String>, String> {
    kode_engine::commands::cwd_history_get(bucket).await
}

#[tauri::command]
pub async fn cwd_history_push(bucket: String, cwd: String) -> Result<(), String> {
    kode_engine::commands::cwd_history_push(bucket, cwd).await
}

#[tauri::command]
pub fn read_clipboard() -> String {
    kode_engine::commands::read_clipboard()
}

#[tauri::command]
pub async fn list_sessions_for_cwd(
    backend_key: String,
    cwd: String,
    offset: Option<usize>,
    limit: Option<usize>,
    app: AppHandle,
) -> Result<SessionPage, String> {
    kode_engine::commands::list_sessions_for_cwd(
        backend_key,
        cwd,
        crate::engine(&app).require::<AppState>()?,
        offset,
        limit,
    )
    .await
}

pub(crate) fn notify_specops(app: &AppHandle, event: &str, payload: &serde_json::Value) {
    use tauri::Manager;
    let js = if event == "locale-changed" {
        format!("window.postMessage({{type:'specops.locale',locale:{payload}}}, '*');")
    } else {
        match payload.as_str() {
            Some("light" | "dark") => {
                format!("document.documentElement.setAttribute('data-theme',{payload});")
            }
            _ => "document.documentElement.removeAttribute('data-theme');".into(),
        }
    };
    for (_, win) in app.webview_windows() {
        if win.label().starts_with("specops-") {
            let _ = win.eval(&js);
        }
    }
}
