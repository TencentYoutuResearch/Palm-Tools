//! Kode's own 1:N palm scan on this Mac: a window shows the account relay's
//! `/palm/capture` page, which runs Palm's H5 SDK against the camera.
//!
//! The page is fetched here and served from a one-shot loopback origin
//! (`http://127.0.0.1:<port>`, a secure context for the camera) instead of
//! being opened from the relay: CloudBase test domains interpose a notice
//! page on browser navigations. The page gets no IPC. It reports by
//! navigating to `kodepalm://result#<json>`, which `on_navigation` intercepts
//! and never loads; only the loopback origin, the SDK origin and `about:` may
//! load. WebKit asks the user for camera access per origin.
//! The SDK records with MediaRecorder and picks its format from the user
//! agent, so the window presents a Safari UA.

use std::sync::Arc;
use std::time::Duration;

use parking_lot::Mutex;
use serde_json::{json, Value};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tokio::sync::oneshot;

const LABEL: &str = "palm-capture";
const SAFARI_UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";
const CAPTURE_TIMEOUT: Duration = Duration::from_secs(180);
/// Result code the page uses for "cancelled"; also used when the window closes.
const CANCELLED: i64 = 10002;

/// Opens the capture window and waits for its result:
/// `{code, message, data:{sessionId,…}}`. Closing the window is code 10002.
#[tauri::command]
pub async fn palm_capture(
    app: AppHandle,
    server_url: String,
    app_id: String,
    sdk_origin: Option<String>,
    locale: Option<String>,
) -> Result<Value, String> {
    if let Some(existing) = app.get_webview_window(LABEL) {
        let _ = existing.set_focus();
        return Err("a palm scan is already open".into());
    }
    let prepared = kode_engine::palm_capture::prepare(
        &server_url,
        &app_id,
        sdk_origin.as_deref(),
        locale.as_deref().unwrap_or("zh-CN"),
    )
    .await?;
    let relay_origin = prepared.url.origin().ascii_serialization();
    let sdk_origin = prepared.sdk_origin.clone();
    let local = prepared.url.clone();

    let (tx, rx) = oneshot::channel::<Value>();
    let slot = Arc::new(Mutex::new(Some(tx)));
    let on_result = slot.clone();
    let window = WebviewWindowBuilder::new(&app, LABEL, WebviewUrl::External(local))
        .title("Kode · Palm")
        .inner_size(480.0, 720.0)
        .resizable(false)
        .user_agent(SAFARI_UA)
        .on_navigation(move |candidate| {
            if let Some(result) = kode_engine::palm_capture::parse_result(candidate) {
                if let Some(tx) = on_result.lock().take() {
                    let _ = tx.send(result);
                }
                return false;
            }
            let origin = candidate.origin().ascii_serialization();
            matches!(candidate.scheme(), "about" | "blob" | "data")
                || origin == relay_origin
                || origin == sdk_origin
        })
        .build()
        .map_err(|error| format!("could not open the palm scan window: {error}"))?;
    let on_close = slot.clone();
    window.on_window_event(move |event| {
        if matches!(event, WindowEvent::Destroyed) {
            if let Some(tx) = on_close.lock().take() {
                let _ = tx.send(json!({"code": CANCELLED, "message": "closed"}));
            }
        }
    });

    let result = tokio::time::timeout(CAPTURE_TIMEOUT, rx).await;
    let _ = window.close();
    match result {
        Ok(Ok(value)) => Ok(value),
        Ok(Err(_)) => Ok(json!({"code": CANCELLED, "message": "closed"})),
        Err(_) => Ok(json!({"code": 10008, "message": "palm capture did not finish in time"})),
    }
}
