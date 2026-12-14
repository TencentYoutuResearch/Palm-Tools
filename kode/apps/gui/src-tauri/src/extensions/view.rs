//! Extension session views as native child webviews of the main window.
//!
//! An iframe would put the extension's loopback origin in a third-party
//! context inside `tauri://`, where WebKit drops the cookies most local web
//! UIs (dsh included) exchange their startup token for. A child webview is a
//! top-level browsing context instead. The frontend owns layout: it reports
//! the rect of the session area and hides the view while a modal is open,
//! because native views always paint above the DOM.
//!
//! One webview per (extension, view) pair is shared by every tab using it;
//! switching tabs tells the page which session to show instead of loading a
//! new page.
//!
//! `embed.js` is the contract between Kode and the page: layout hints,
//! window dragging, `kodeHost.request` (view → host, delivered here as a
//! `kode-host://` navigation that never loads) and `extension_view_post`
//! (host → view).

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

#[cfg(target_os = "windows")]
use kode_core::process::HideConsole;
use parking_lot::Mutex;
use serde::Deserialize;
use tauri::webview::PageLoadEvent;
use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, WebviewBuilder, WebviewUrl,
};
use tokio::sync::Notify;

use super::manifest::ViewSpec;
use kode_engine::extensions::ExtensionHost;
fn host(app: &AppHandle) -> Result<kode_engine::host::State<ExtensionHost>, String> {
    crate::engine(app).require::<ExtensionHost>()
}
fn app_version(app: &AppHandle) -> String { crate::engine(app).version().to_string() }


/// `{ extension, view, action, params }` from `kodeHost.request`.
pub const ACTION_EVENT: &str = "extension-view-action";
const ACTION_SCHEME: &str = "kode-host";
const EMBED_SCRIPT: &str = include_str!("../../../../../deploy/embed.js");

#[derive(Default)]
pub struct Views {
    /// webview label → extension id, for cleanup when an extension goes away.
    labels: Mutex<HashMap<String, String>>,
    /// Pages still loading, by webview label. Their view stays off screen
    /// until the page is up, so nobody clicks into a half-built page.
    loading: Mutex<HashMap<String, Arc<Notify>>>,
    /// Child webview label currently covering the entire main window on macOS.
    /// While covered, the underlying `main` WKWebView is hidden off-screen so
    /// its NSTrackingArea cannot fight the top webview over NSCursor (hand vs
    /// arrow flicker) and WindowServer does not composite both full-window views.
    #[cfg(target_os = "macos")]
    covering_main: Mutex<Option<String>>,
}

/// Longest wait for a page before showing it anyway.
const LOAD_TIMEOUT: Duration = Duration::from_secs(30);
/// Where a loading view waits: off every screen, at its real size.
const OFF_SCREEN: LogicalPosition<f64> = LogicalPosition {
    x: -100_000.0,
    y: -100_000.0,
};

impl Views {
    fn start_loading(&self, label: &str) -> Arc<Notify> {
        self.loading
            .lock()
            .entry(label.to_string())
            .or_insert_with(|| Arc::new(Notify::new()))
            .clone()
    }

    fn finish_loading(&self, label: &str) {
        if let Some(notify) = self.loading.lock().remove(label) {
            notify.notify_waiters();
        }
    }

    /// Resolve once `label`'s page has loaded (or at once if it is not loading).
    async fn wait_loaded(&self, label: &str) {
        let Some(notify) = self.loading.lock().get(label).cloned() else {
            return;
        };
        let loaded = notify.notified();
        tokio::pin!(loaded);
        loaded.as_mut().enable();
        if !self.loading.lock().contains_key(label) {
            return;
        }
        if tokio::time::timeout(LOAD_TIMEOUT, loaded).await.is_err() {
            tracing::warn!(target: "extension", %label, "view page did not finish loading; showing it anyway");
            self.loading.lock().remove(label);
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

fn label(extension: &str, view: &str) -> String {
    // Labels allow only alphanumerics and `-/:_`.
    let clean = |s: &str| s.replace('.', "_");
    format!("ext-{}-{}", clean(extension), clean(view))
}

/// Show (creating on first use) an extension view at `rect`. `fragment` is
/// applied as the page's location hash, which is how views receive the
/// session to display.
#[tauri::command]
pub async fn extension_view_show(
    app: AppHandle,
    extension: String,
    view: String,
    rect: Rect,
    fragment: Option<String>,
) -> Result<(), String> {
    let label = label(&extension, &view);
    let position = LogicalPosition::new(rect.x, rect.y);
    let size = LogicalSize::new(rect.width.max(1.0), rect.height.max(1.0));
    let existing = app.get_webview(&label);
    // Fast path for layout updates; a backend that restarted serves on a new
    // origin and the page has to follow it.
    let live = existing.as_ref().is_some_and(|webview| {
        let served = host(&app)
            .ok()
            .and_then(|h| h.backend_status(&extension))
            .map(|r| origin(&r.url));
        served.is_some() && served == webview.url().ok().map(|url| origin(url.as_str()))
    });
    let views = app.state::<Views>();
    if let (Some(webview), true) = (&existing, live) {
        // Its page may still be loading from an earlier show.
        views.wait_loaded(&label).await;
        let scale = webview.window().scale_factor().unwrap_or(1.0);
        let pos_changed = webview
            .position()
            .ok()
            .map(|p| p.to_logical::<f64>(scale))
            .is_none_or(|cur| (cur.x - position.x).abs() > 0.5 || (cur.y - position.y).abs() > 0.5);
        let size_changed = webview
            .size()
            .ok()
            .map(|s| s.to_logical::<f64>(scale))
            .is_none_or(|cur| {
                (cur.width - size.width).abs() > 0.5 || (cur.height - size.height).abs() > 0.5
            });
        if pos_changed {
            webview.set_position(position).map_err(|e| e.to_string())?;
        }
        if size_changed {
            webview.set_size(size).map_err(|e| e.to_string())?;
        }
        if let Some(fragment) = fragment {
            set_hash(&webview, &fragment)?;
        }
        webview.show().map_err(|e| e.to_string())?;
        sync_main_occlusion(&app, &label, rect, &webview);
        return Ok(());
    }

    let (contribution, running) = {
        let worker = app.clone();
        let extension = extension.clone();
        let view = view.clone();
        tauri::async_runtime::spawn_blocking(move || -> Result<_, String> {
            let host = host(&worker)?;
            let version = app_version(&worker);
            let (manifest, _) = host
                .active(&extension, &version)
                .map_err(|e| format!("{e:#}"))?;
            let contribution = manifest
                .view(&view)
                .ok_or_else(|| format!("{extension} has no view {view}"))?;
            let running = host.ensure_backend(&extension, &version)?;
            Ok((contribution, running))
        })
        .await
        .map_err(|e| e.to_string())??
    };
    let mut url = super::backend::validate_url(&running.url)?;
    if contribution.path != "/" {
        url.set_path(&contribution.path);
    }
    if let Some(fragment) = &fragment {
        url.set_fragment(Some(fragment));
    }
    if let Some(webview) = existing {
        views.start_loading(&label);
        webview
            .set_position(OFF_SCREEN)
            .map_err(|e| e.to_string())?;
        webview.set_size(size).map_err(|e| e.to_string())?;
        webview.navigate(url).map_err(|e| e.to_string())?;
        webview.show().map_err(|e| e.to_string())?;
        views.wait_loaded(&label).await;
        webview.set_position(position).map_err(|e| e.to_string())?;
        sync_main_occlusion(&app, &label, rect, &webview);
        return Ok(());
    }

    let window = app.get_window("main").ok_or("main window unavailable")?;
    let actions = app.clone();
    let (action_extension, action_view) = (extension.clone(), view.clone());
    let recovery_label = label.clone();
    let loads = app.clone();
    let builder = WebviewBuilder::new(&label, WebviewUrl::External(url))
        // Let the page take file drops as plain HTML5 events, like in a browser.
        .disable_drag_drop_handler()
        .initialization_script(embed_script(&contribution, extension == "kode.new-ui" && view == "dsh"))
        .on_page_load(move |webview, payload| {
            if payload.event() == PageLoadEvent::Finished {
                loads.state::<Views>().finish_loading(webview.label());
            }
        })
        // Loopback pages only; anything else opens in the system browser.
        .on_navigation(move |target| {
            if target.scheme() == ACTION_SCHEME {
                let params = target
                    .query_pairs()
                    .find(|(key, _)| key == "params")
                    .and_then(|(_, value)| serde_json::from_str::<serde_json::Value>(&value).ok())
                    .unwrap_or_default();
                let action = target.host_str().unwrap_or_default().to_string();
                if action == "hide-window" {
                    if let Err(error) = crate::commands::hide_main_window_handle(&actions) {
                        tracing::warn!(target: "window", %error, "extension view hide-window failed");
                    }
                    return false;
                }
                if action == "interface-preferences-changed" {
                    if action_extension == "kode.new-ui" && action_view == "dsh" {
                        if let Ok(prefs) = serde_json::from_value::<
                            crate::model_monitor::ModelMonitorPreferences,
                        >(params) {
                            if prefs.has_valid_period() {
                                crate::model_monitor::apply_interface_preferences(&actions, prefs);
                            }
                        }
                    }
                    return false;
                }
                if action == "reconnect-local-dsh" {
                    tracing::warn!(target: "extension", extension = %action_extension, view = %action_view, "dsh view hit token sign-in page; reconnecting with fresh URL");
                    if action_extension == "kode.new-ui" && action_view == "dsh" {
                        let app = actions.clone();
                        let label = recovery_label.clone();
                        tauri::async_runtime::spawn(async move {
                            let Some(webview) = app.get_webview(&label) else { return };
                            let Some(running) = crate::engine(&app).state::<ExtensionHost>().backend_status("kode.new-ui") else { return };
                            let Ok(url) = super::backend::validate_url(&running.url) else { return };
                            if webview.url().is_ok_and(|here| here.origin() == url.origin()) {
                                let _ = webview.navigate(url);
                            }
                        });
                    }
                    return false;
                }
                if action == "view-diag" {
                    let level = params["level"].as_str().unwrap_or("info");
                    let event = params["event"].as_str().unwrap_or("unknown");
                    let message = params["message"].as_str().unwrap_or("");
                    match level {
                        "error" => tracing::error!(target: "extension", extension = %action_extension, view = %action_view, %event, %message, "view page diagnostic"),
                        "warn" => tracing::warn!(target: "extension", extension = %action_extension, view = %action_view, %event, %message, "view page diagnostic"),
                        _ => tracing::info!(target: "extension", extension = %action_extension, view = %action_view, %event, %message, "view page diagnostic"),
                    }
                    return false;
                }
                tracing::info!(target: "extension", extension = %action_extension, %action, %params, "view action");
                let _ = actions.emit_to(
                    "main",
                    ACTION_EVENT,
                    serde_json::json!({"extension": action_extension, "view": action_view, "action": action, "params": params}),
                );
                return false;
            }
            let local = matches!(target.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"));
            if !local && matches!(target.scheme(), "http" | "https") {
                let _ = open_external(target.as_str());
            }
            local || target.scheme() == "about"
        });
    views.start_loading(&label);
    let webview = match window.add_child(builder, OFF_SCREEN, size) {
        Ok(webview) => webview,
        Err(error) => {
            views.finish_loading(&label);
            return Err(error.to_string());
        }
    };
    views.labels.lock().insert(label.clone(), extension);
    views.wait_loaded(&label).await;
    webview.set_position(position).map_err(|e| e.to_string())?;
    sync_main_occlusion(&app, &label, rect, &webview);
    Ok(())
}

/// Show an extension panel inside another extension's view: the host view
/// (dsh) lends an area of its page by reporting its rect, and Kode places
/// the panel's own webview there. `restack` recreates a panel webview made
/// before the host view, since native child views stack by creation order.
#[tauri::command]
pub async fn extension_view_show_in(
    app: AppHandle,
    extension: String,
    view: String,
    host_extension: String,
    host_view: String,
    rect: Rect,
    restack: bool,
) -> Result<(), String> {
    let container = app
        .get_webview(&label(&host_extension, &host_view))
        .ok_or("host view is not open")?;
    let scale = container
        .window()
        .scale_factor()
        .map_err(|e| e.to_string())?;
    let origin = container
        .position()
        .map_err(|e| e.to_string())?
        .to_logical::<f64>(scale);
    if restack {
        let own = label(&extension, &view);
        if let Some(existing) = app.get_webview(&own) {
            app.state::<Views>()
                .labels
                .lock()
                .remove(&own);
            let _ = existing.close();
        }
    }
    let rect = Rect {
        x: origin.x + rect.x,
        y: origin.y + rect.y,
        width: rect.width,
        height: rect.height,
    };
    extension_view_show(app, extension, view, rect, None).await
}

#[tauri::command]
pub fn extension_view_hide(
    app: AppHandle,
    extension: Option<String>,
    view: Option<String>,
) -> Result<(), String> {
    let views = app.state::<Views>();
    let only = extension
        .as_deref()
        .zip(view.as_deref())
        .map(|(e, v)| label(e, v));
    let labels: Vec<_> = views
        .labels
        .lock()
        .iter()
        .filter(|(_, owner)| extension.as_deref().is_none_or(|id| id == owner.as_str()))
        .map(|(label, _)| label.clone())
        .filter(|label| only.as_ref().is_none_or(|only| only == label))
        .collect();
    restore_main_if_uncovered(&app, &labels);
    for label in labels {
        if let Some(webview) = app.get_webview(&label) {
            // A hidden WKWebView still takes file drags over its frame, so
            // Finder drops never reach Kode's terminals. Move it out of the way;
            // show() puts it back in place before revealing it.
            webview
                .set_position(OFF_SCREEN)
                .map_err(|e| e.to_string())?;
            webview.hide().map_err(|e| e.to_string())?;
        }
    }
    // A hidden view can still be the window's first responder (e.g. after its
    // TUI button), which would swallow typing meant for Kode's terminal. A
    // single panel closes inside another view, which keeps the focus.
    if only.is_none() {
        if let Some(main) = app.get_webview("main") {
            let _ = main.set_focus();
        }
    }
    Ok(())
}

/// Run a host-authored script in a view. The frontend uses this to drive
/// views; it is never fed extension-provided strings.
#[tauri::command]
pub fn extension_view_eval(
    app: AppHandle,
    extension: String,
    view: String,
    script: String,
) -> Result<bool, String> {
    let Some(webview) = app.get_webview(&label(&extension, &view)) else {
        return Ok(false);
    };
    webview.eval(&script).map_err(|e| e.to_string())?;
    Ok(true)
}

/// Deliver a message to a view (`kode-host` event; `toast` is drawn by the
/// bridge itself).
#[tauri::command]
pub fn extension_view_post(
    app: AppHandle,
    extension: String,
    view: String,
    message: serde_json::Value,
) -> Result<bool, String> {
    let Some(webview) = app.get_webview(&label(&extension, &view)) else {
        return Ok(false);
    };
    let message = serde_json::to_string(&message).map_err(|e| e.to_string())?;
    webview
        .eval(format!(
            "window.__kodeHostReceive && window.__kodeHostReceive({message})"
        ))
        .map_err(|e| e.to_string())?;
    Ok(true)
}

fn origin(url: &str) -> Option<String> {
    url::Url::parse(url)
        .ok()
        .map(|url| url.origin().ascii_serialization())
}

fn platform() -> &'static str {
    if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "windows") {
        "windows"
    } else {
        "linux"
    }
}

fn embed_script(view: &ViewSpec, local_dsh: bool) -> String {
    let platform = platform();
    let mut attributes = serde_json::Map::new();
    for key in ["*", platform] {
        for (name, value) in view.html_attributes.get(key).into_iter().flatten() {
            attributes.insert(name.clone(), value.clone().into());
        }
    }
    let config = serde_json::json!({
        "platform": platform,
        "localDsh": local_dsh,
        "attributes": attributes,
        "drag": view.drag_region,
    });
    EMBED_SCRIPT.replace("__KODE_EMBED_CONFIG__", &config.to_string())
}

/// Close every view of an extension (disable, uninstall, restart).
pub fn close_extension(app: &AppHandle, extension: &str) {
    let Some(views) = app.try_state::<Views>() else {
        return;
    };
    let labels: Vec<_> = {
        let mut labels = views.labels.lock();
        let owned: Vec<_> = labels
            .iter()
            .filter(|(_, owner)| owner.as_str() == extension)
            .map(|(label, _)| label.clone())
            .collect();
        for label in &owned {
            labels.remove(label);
        }
        owned
    };
    restore_main_if_uncovered(app, &labels);
    for label in labels {
        if let Some(webview) = app.get_webview(&label) {
            let _ = webview.close();
        }
    }
}

#[cfg(target_os = "macos")]
fn sync_main_occlusion(app: &AppHandle, label: &str, rect: Rect, webview: &tauri::Webview) {
    let Some(window) = app.get_window("main") else {
        return;
    };
    let Ok(inner) = window.inner_size() else {
        return;
    };
    let scale = window.scale_factor().unwrap_or(1.0);
    let logical = inner.to_logical::<f64>(scale);
    let covers_window = logical.width > 1.0
        && logical.height > 1.0
        && rect.x <= 2.0
        && rect.y <= 2.0
        && rect.width >= logical.width - 2.0
        && rect.height >= logical.height - 2.0;

    let views = app.state::<Views>();
    let mut covering = views.covering_main.lock();
    if covers_window {
        let newly_covered = covering.as_deref() != Some(label);
        *covering = Some(label.to_string());
        drop(covering);
        if newly_covered {
            if let Some(main) = app.get_webview("main") {
                let _ = main.set_position(OFF_SCREEN);
                let _ = main.hide();
            }
            let _ = webview.set_focus();
        }
    } else if covering.as_deref() == Some(label) {
        *covering = None;
        drop(covering);
        restore_main_webview(app);
    }
}

#[cfg(not(target_os = "macos"))]
fn sync_main_occlusion(_app: &AppHandle, _label: &str, _rect: Rect, _webview: &tauri::Webview) {}

#[cfg(target_os = "macos")]
fn restore_main_if_uncovered(app: &AppHandle, hiding: &[String]) {
    let Some(views) = app.try_state::<Views>() else {
        return;
    };
    let mut covering = views.covering_main.lock();
    let uncovered = covering
        .as_ref()
        .is_some_and(|active| hiding.iter().any(|label| label == active));
    if uncovered {
        *covering = None;
        drop(covering);
        restore_main_webview(app);
    }
}

#[cfg(not(target_os = "macos"))]
fn restore_main_if_uncovered(_app: &AppHandle, _hiding: &[String]) {}

#[cfg(target_os = "macos")]
fn restore_main_webview(app: &AppHandle) {
    let Some(main) = app.get_webview("main") else {
        return;
    };
    if let Some(window) = app.get_window("main") {
        if let Ok(inner) = window.inner_size() {
            let scale = window.scale_factor().unwrap_or(1.0);
            let logical = inner.to_logical::<f64>(scale);
            if logical.width > 1.0 && logical.height > 1.0 {
                let _ = main.set_size(logical);
            }
        }
    }
    let _ = main.set_position(LogicalPosition::new(0.0, 0.0));
    let _ = main.show();
}

/// Keep a full-window covering extension view (and the hidden main webview's
/// viewport size) synchronized when the macOS main window resizes.
#[cfg(target_os = "macos")]
pub fn on_main_window_resized(app: &AppHandle, size: tauri::PhysicalSize<u32>) {
    if size.width == 0 || size.height == 0 {
        return;
    }
    let Some(views) = app.try_state::<Views>() else {
        return;
    };
    let Some(label) = views.covering_main.lock().clone() else {
        return;
    };
    let Some(window) = app.get_window("main") else {
        return;
    };
    let scale = window.scale_factor().unwrap_or(1.0);
    let logical = size.to_logical::<f64>(scale);
    if let Some(webview) = app.get_webview(&label) {
        let _ = webview.set_position(LogicalPosition::new(0.0, 0.0));
        let _ = webview.set_size(logical);
    }
    if let Some(main) = app.get_webview("main") {
        let _ = main.set_size(logical);
    }
}

fn set_hash(webview: &tauri::Webview, fragment: &str) -> Result<(), String> {
    let literal = serde_json::to_string(fragment).map_err(|e| e.to_string())?;
    webview
        .eval(format!(
            "if (location.hash.slice(1) !== {literal}) location.hash = {literal};"
        ))
        .map_err(|e| e.to_string())
}

fn open_external(url: &str) -> std::io::Result<()> {
    #[cfg(target_os = "macos")]
    let mut command = std::process::Command::new("open");
    #[cfg(target_os = "windows")]
    let mut command = {
        let mut c = std::process::Command::new("cmd").hide_console();
        c.args(["/C", "start", ""]);
        c
    };
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut command = std::process::Command::new("xdg-open");
    command.arg(url).spawn().map(|_| ())
}
