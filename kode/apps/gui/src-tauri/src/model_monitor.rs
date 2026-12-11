//! 系统级 model token 与订阅额度刘海窗口（与 DSH `desktop-shell.js` 行为完全统一）。
//!
//! 1. 单一伴随窗口跟随主窗口（`main`）所在显示器：主窗口移动到哪块屏幕，刘海就
//!    自动切到那块屏幕顶部中央；主窗口最小化或隐藏时一并隐藏；切换到其他应用时保
//!    留在主窗口所在屏幕，不跳回内置屏也不自动消失。
//! 2. 在带硬件刘海的 MacBook 屏幕上，于 AppKit 主线程直接读取 `NSScreen`
//!    `auxiliaryTopLeftArea..auxiliaryTopRightArea` 与 `safeAreaInsets.top`，把
//!    真实摄像头缺口居中留白，左右两翼对称排布在菜单栏安全区；无刘海显示器使用
//!    28pt 紧凑顶部胶条。
//! 3. 收起态按实际可见刘海尺寸精确裁剪原生窗口，直接响应点击（无需鼠标穿透轮询或
//!    1 秒悬停自动弹开）；展开态切至 640pt 面板画布并在动画完成后按面板真实高度收紧。

use serde::Serialize;
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, LazyLock, Mutex,
    },
};
#[cfg(not(target_os = "macos"))]
use tauri::PhysicalPosition;
use tauri::{Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

const MODEL_MONITOR_LABEL: &str = "kode-model-monitor";
const MODEL_MONITOR_LAYOUT_EVENT: &str = "model-monitor-layout-changed";

const DEFAULT_COLLAPSED_WIDTH: f64 = 250.0;
const DEFAULT_WING_WIDTH: f64 = 116.0;
const MAX_WING_WIDTH: f64 = 280.0;
const DEFAULT_PLAIN_HEIGHT: f64 = 28.0;
const SIMULATED_NOTCH_WIDTH: f64 = 185.0;
const FALLBACK_CAMERA_NOTCH_WIDTH: f64 = 200.0;
const FALLBACK_CAMERA_NOTCH_HEIGHT: f64 = 32.0;
const EXPANDED_WIDTH: f64 = 640.0;
const EXPANDED_HEIGHT: f64 = 820.0;
const EXPANDED_MIN_HEIGHT: f64 = 120.0;
#[cfg(target_os = "macos")]
const FULLSCREEN_REFRESH_DELAYS_MS: [u64; 2] = [180, 720];

#[derive(Clone, Copy, Debug, PartialEq)]
struct MeasuredNotchCutout {
    width: f64,
    height: f64,
    center_offset_x: f64,
}

#[derive(Clone, Copy, Debug)]
struct MonitorState {
    expanded: bool,
    fitted_height: Option<f64>,
    collapsed_width: f64,
    wing_width: f64,
    last_emitted: Option<ModelMonitorLayout>,
}

impl Default for MonitorState {
    fn default() -> Self {
        Self {
            expanded: false,
            fitted_height: None,
            collapsed_width: DEFAULT_COLLAPSED_WIDTH,
            wing_width: DEFAULT_WING_WIDTH,
            last_emitted: None,
        }
    }
}

static MONITOR_STATE: LazyLock<Mutex<MonitorState>> =
    LazyLock::new(|| Mutex::new(MonitorState::default()));
static MEASURED_NOTCH_CUTOUTS: LazyLock<Mutex<HashMap<String, MeasuredNotchCutout>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelMonitorLayout {
    pub is_notched: bool,
    pub notch_width: f64,
    pub notch_height: f64,
    pub menu_bar_height: f64,
    pub camera_center: f64,
    pub wing_width: f64,
}

impl ModelMonitorLayout {
    fn fallback_plain(collapsed_width: f64, wing_width: f64) -> Self {
        Self {
            is_notched: false,
            notch_width: SIMULATED_NOTCH_WIDTH,
            notch_height: DEFAULT_PLAIN_HEIGHT,
            menu_bar_height: DEFAULT_PLAIN_HEIGHT,
            camera_center: collapsed_width.max(DEFAULT_COLLAPSED_WIDTH) / 2.0,
            wing_width: wing_width.max(DEFAULT_WING_WIDTH),
        }
    }

    fn collapsed_height(self) -> f64 {
        self.notch_height.ceil()
    }
}

pub fn create_model_monitor(app: &tauri::AppHandle) -> Result<(), String> {
    let coexisting = std::env::var("KODE_DISABLE_SINGLE_INSTANCE").as_deref() == Ok("1");
    if coexisting && std::env::var("KODE_MODEL_MONITOR").as_deref() != Ok("1") {
        return Ok(());
    }
    if let Ok(mut state) = MONITOR_STATE.lock() {
        *state = MonitorState::default();
    }
    let window = if let Some(existing) = app.get_webview_window(MODEL_MONITOR_LABEL) {
        existing
    } else {
        WebviewWindowBuilder::new(
            app,
            MODEL_MONITOR_LABEL,
            WebviewUrl::App("index.html?model_monitor=1".into()),
        )
        .title("")
        .inner_size(DEFAULT_COLLAPSED_WIDTH, DEFAULT_PLAIN_HEIGHT)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .closable(false)
        .always_on_top(true)
        .visible_on_all_workspaces(true)
        .skip_taskbar(true)
        .focused(false)
        .build()
        .map_err(|error| format!("create model monitor window failed: {error}"))?
    };

    let _ = window.set_ignore_cursor_events(false);
    let _ = sync_model_monitor_with_main(app)?;
    install_model_monitor_main_window_listener(app);
    start_model_monitor_display_sync(app);
    Ok(())
}

fn is_model_monitor_window(window: &WebviewWindow) -> bool {
    window.label() == MODEL_MONITOR_LABEL
}

fn install_model_monitor_main_window_listener(app: &tauri::AppHandle) {
    if let Some(main) = app.get_window("main") {
        let app = app.clone();
        let refresh_generation = Arc::new(AtomicU64::new(0));
        main.on_window_event(move |event| match event {
            tauri::WindowEvent::Destroyed => {
                refresh_generation.fetch_add(1, Ordering::AcqRel);
                if let Some(window) = app.get_webview_window(MODEL_MONITOR_LABEL) {
                    let _ = window.close();
                }
            }
            tauri::WindowEvent::Moved(_)
            | tauri::WindowEvent::Resized(_)
            | tauri::WindowEvent::ScaleFactorChanged { .. }
            | tauri::WindowEvent::Focused(_) => {
                let _ = sync_model_monitor_with_main(&app);
                schedule_model_monitors_post_transition_refresh(&app, refresh_generation.clone());
            }
            _ => {}
        });
    }
}

static DISPLAY_SYNC_GENERATION: AtomicU64 = AtomicU64::new(0);

fn start_model_monitor_display_sync(app: &tauri::AppHandle) {
    let generation = DISPLAY_SYNC_GENERATION.fetch_add(1, Ordering::AcqRel) + 1;
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut timer = tokio::time::interval(std::time::Duration::from_millis(600));
        timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            timer.tick().await;
            if app.get_window("main").is_none()
                || DISPLAY_SYNC_GENERATION.load(Ordering::Acquire) != generation
            {
                break;
            }
            let app_for_sync = app.clone();
            if app
                .run_on_main_thread(move || {
                    let _ = sync_model_monitor_with_main(&app_for_sync);
                })
                .is_err()
            {
                break;
            }
        }
    });
}

#[cfg(target_os = "macos")]
fn schedule_model_monitors_post_transition_refresh(
    app: &tauri::AppHandle,
    refresh_generation: Arc<AtomicU64>,
) {
    let generation = refresh_generation.fetch_add(1, Ordering::AcqRel) + 1;
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut elapsed_ms = 0;
        for delay_ms in FULLSCREEN_REFRESH_DELAYS_MS {
            tokio::time::sleep(std::time::Duration::from_millis(delay_ms - elapsed_ms)).await;
            elapsed_ms = delay_ms;
            if refresh_generation.load(Ordering::Acquire) != generation {
                break;
            }
            let app_for_refresh = app.clone();
            let refresh_generation = refresh_generation.clone();
            if app
                .run_on_main_thread(move || {
                    if refresh_generation.load(Ordering::Acquire) != generation {
                        return;
                    }
                    let _ = sync_model_monitor_with_main(&app_for_refresh);
                })
                .is_err()
            {
                break;
            }
        }
    });
}

#[cfg(not(target_os = "macos"))]
fn schedule_model_monitors_post_transition_refresh(
    _app: &tauri::AppHandle,
    _refresh_generation: Arc<AtomicU64>,
) {
}

#[tauri::command]
pub fn model_monitor_set_hit_size(
    window: WebviewWindow,
    _width: f64,
    _height: f64,
) -> Result<(), String> {
    if !is_model_monitor_window(&window) {
        return Err("model monitor hit size is only available to its own window".into());
    }
    Ok(())
}

#[tauri::command]
pub fn model_monitor_set_metrics(
    window: WebviewWindow,
    collapsed_width: f64,
    wing_width: f64,
) -> Result<ModelMonitorLayout, String> {
    if !is_model_monitor_window(&window) {
        return Err("model monitor metrics are only available to its own window".into());
    }
    if !collapsed_width.is_finite() || !wing_width.is_finite() {
        return Err("model monitor metrics must be finite".into());
    }
    if let Ok(mut state) = MONITOR_STATE.lock() {
        state.collapsed_width = collapsed_width.clamp(DEFAULT_COLLAPSED_WIDTH, EXPANDED_WIDTH);
        state.wing_width = wing_width.clamp(DEFAULT_WING_WIDTH, MAX_WING_WIDTH);
    }
    sync_model_monitor_with_main(window.app_handle())
}

#[tauri::command]
pub fn model_monitor_set_expanded(
    window: WebviewWindow,
    expanded: bool,
) -> Result<ModelMonitorLayout, String> {
    if !is_model_monitor_window(&window) {
        return Err("model monitor resize is only available to its own window".into());
    }
    let _ = window.set_ignore_cursor_events(false);
    if let Ok(mut state) = MONITOR_STATE.lock() {
        state.expanded = expanded;
        state.fitted_height = None;
    }
    let layout = sync_model_monitor_with_main(window.app_handle())?;
    if expanded {
        let _ = window.set_focus();
    }
    Ok(layout)
}

#[tauri::command]
pub fn model_monitor_fit_height(window: WebviewWindow, height: f64) -> Result<(), String> {
    if !is_model_monitor_window(&window) {
        return Err("model monitor resize is only available to its own window".into());
    }
    if !height.is_finite() {
        return Err("model monitor height must be finite".into());
    }
    let should_sync = if let Ok(mut state) = MONITOR_STATE.lock() {
        if !state.expanded {
            false
        } else {
            let next = fitted_expanded_height(height);
            if state
                .fitted_height
                .is_some_and(|prev| (prev - next).abs() < 1.0)
            {
                false
            } else {
                state.fitted_height = Some(next);
                true
            }
        }
    } else {
        false
    };
    if should_sync {
        let _ = sync_model_monitor_with_main(window.app_handle())?;
    }
    Ok(())
}

#[tauri::command]
pub fn model_monitor_reposition(window: WebviewWindow) -> Result<ModelMonitorLayout, String> {
    if !is_model_monitor_window(&window) {
        return Err("model monitor reposition is only available to its own window".into());
    }
    sync_model_monitor_with_main(window.app_handle())
}

fn fitted_expanded_height(height: f64) -> f64 {
    height.clamp(EXPANDED_MIN_HEIGHT, EXPANDED_HEIGHT)
}

fn resolve_notch_cutout(
    screen_width: f64,
    safe_top: f64,
    aux_left_max_x_in_screen: Option<f64>,
    aux_right_min_x_in_screen: Option<f64>,
    previous: Option<MeasuredNotchCutout>,
    is_builtin: bool,
    raw_menu_bar_height: f64,
) -> (Option<MeasuredNotchCutout>, ModelMonitorLayout) {
    // 100% aligned with DSH's `screen-layout.m` + `desktop-shell.js`:
    // 1) Physical camera housing gap = right_edge - left_edge (no synthetic +4 padding).
    // 2) Cache across Full-Screen Space transitions where auxiliary areas report empty.
    // 3) Built-in MacBook screen launched directly in full-screen with >=30pt menu bar
    //    falls back to 200x32 camera clearance.
    // 4) Un-notched external screens use a 28pt pill height (`menuHeight || 28` in DSH).
    let effective_menu_height = if raw_menu_bar_height < 1.0 {
        DEFAULT_PLAIN_HEIGHT
    } else {
        raw_menu_bar_height.max(22.0)
    };
    let measured = match (aux_left_max_x_in_screen, aux_right_min_x_in_screen) {
        (Some(left_edge), Some(right_edge))
            if safe_top > 0.5 && right_edge > left_edge + 1.0 =>
        {
            Some(MeasuredNotchCutout {
                width: (right_edge - left_edge).max(0.0),
                height: safe_top,
                center_offset_x: (left_edge + right_edge) / 2.0,
            })
        }
        _ => previous,
    };

    if let Some(cutout) = measured {
        return (
            Some(cutout),
            ModelMonitorLayout {
                is_notched: true,
                notch_width: cutout.width,
                notch_height: cutout.height,
                menu_bar_height: effective_menu_height,
                camera_center: cutout.center_offset_x,
                wing_width: DEFAULT_WING_WIDTH,
            },
        );
    }

    if is_builtin && raw_menu_bar_height >= 30.0 {
        return (
            None,
            ModelMonitorLayout {
                is_notched: true,
                notch_width: FALLBACK_CAMERA_NOTCH_WIDTH,
                notch_height: FALLBACK_CAMERA_NOTCH_HEIGHT,
                menu_bar_height: effective_menu_height,
                camera_center: screen_width / 2.0,
                wing_width: DEFAULT_WING_WIDTH,
            },
        );
    }

    let plain_height = if raw_menu_bar_height < 1.0 {
        DEFAULT_PLAIN_HEIGHT
    } else {
        raw_menu_bar_height.clamp(22.0, DEFAULT_PLAIN_HEIGHT)
    };
    (
        None,
        ModelMonitorLayout {
            is_notched: false,
            notch_width: SIMULATED_NOTCH_WIDTH,
            notch_height: plain_height,
            menu_bar_height: effective_menu_height,
            camera_center: screen_width / 2.0,
            wing_width: DEFAULT_WING_WIDTH,
        },
    )
}

#[cfg(target_os = "macos")]
fn run_on_appkit_main_thread<T: Send + 'static>(
    app: &tauri::AppHandle,
    f: impl FnOnce(objc2_foundation::MainThreadMarker) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    #[allow(deprecated)]
    if let Some(mtm) = objc2_foundation::MainThreadMarker::new() {
        return f(mtm);
    }
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    app.run_on_main_thread(move || {
        #[allow(deprecated)]
        let result = match objc2_foundation::MainThreadMarker::new() {
            Some(mtm) => f(mtm),
            None => Err("AppKit main thread marker unavailable".into()),
        };
        let _ = tx.send(result);
    })
    .map_err(|error| format!("dispatch to AppKit main thread failed: {error}"))?;
    rx.recv()
        .map_err(|error| format!("receive AppKit main thread result failed: {error}"))?
}

#[cfg(target_os = "macos")]
fn is_builtin_macos_display_for_quartz_rect(
    quartz_x: f64,
    quartz_y: f64,
    width: f64,
    height: f64,
) -> bool {
    use core_graphics::display::CGDisplay;

    let Ok(ids) = CGDisplay::active_displays() else {
        return false;
    };
    ids.into_iter().any(|id| {
        let display = CGDisplay::new(id);
        let bounds = display.bounds();
        (bounds.origin.x - quartz_x).abs() < 2.0
            && (bounds.origin.y - quartz_y).abs() < 2.0
            && (bounds.size.width - width).abs() < 2.0
            && (bounds.size.height - height).abs() < 2.0
            && display.is_builtin()
    })
}

#[cfg(target_os = "macos")]
fn sync_model_monitor_with_main(app: &tauri::AppHandle) -> Result<ModelMonitorLayout, String> {
    let handle = app.clone();
    run_on_appkit_main_thread(app, move |mtm| sync_model_monitor_on_main_thread(&handle, mtm))
}

#[cfg(target_os = "macos")]
fn sync_model_monitor_on_main_thread(
    app: &tauri::AppHandle,
    mtm: objc2_foundation::MainThreadMarker,
) -> Result<ModelMonitorLayout, String> {
    use objc2_app_kit::{NSScreen, NSWindow, NSWindowOrderingMode};
    use objc2_foundation::{NSPoint, NSRect, NSSize};

    let (expanded, fitted_height, collapsed_width, wing_width) = MONITOR_STATE
        .lock()
        .map(|s| (s.expanded, s.fitted_height, s.collapsed_width, s.wing_width))
        .unwrap_or((false, None, DEFAULT_COLLAPSED_WIDTH, DEFAULT_WING_WIDTH));

    let Some(monitor_win) = app.get_webview_window(MODEL_MONITOR_LABEL) else {
        return Ok(ModelMonitorLayout::fallback_plain(
            collapsed_width,
            wing_width,
        ));
    };
    let Some(main_win) = app.get_window("main") else {
        return Ok(ModelMonitorLayout::fallback_plain(
            collapsed_width,
            wing_width,
        ));
    };

    let monitor_raw = monitor_win
        .ns_window()
        .map_err(|error| format!("get model monitor NSWindow failed: {error}"))?;
    let main_raw = main_win
        .ns_window()
        .map_err(|error| format!("get main NSWindow failed: {error}"))?;
    // SAFETY: Both pointers belong to live Tauri windows and we are guaranteed
    // to be executing on the AppKit main thread via `MainThreadMarker`.
    let monitor_ns: &NSWindow = unsafe { &*monitor_raw.cast() };
    let main_ns: &NSWindow = unsafe { &*main_raw.cast() };

    // Match DSH `desktop-shell.js`: hide the island when the owner window is hidden or minimized.
    if !main_ns.isVisible() || main_ns.isMiniaturized() {
        if let Some(parent) = monitor_ns.parentWindow() {
            parent.removeChildWindow(monitor_ns);
        }
        monitor_ns.orderOut(None);
        if let Ok(mut state) = MONITOR_STATE.lock() {
            state.expanded = false;
            state.fitted_height = None;
        }
        return Ok(ModelMonitorLayout::fallback_plain(
            collapsed_width,
            wing_width,
        ));
    }

    let screens = NSScreen::screens(mtm);
    if screens.count() == 0 {
        return Ok(ModelMonitorLayout::fallback_plain(
            collapsed_width,
            wing_width,
        ));
    }
    let primary_frame = screens.objectAtIndex(0).frame();
    let primary_top = primary_frame.origin.y + primary_frame.size.height;

    // Follow whichever display the main Kode window currently lives on!
    let screen = main_ns
        .screen()
        .or_else(|| NSScreen::mainScreen(mtm))
        .unwrap_or_else(|| screens.objectAtIndex(0));

    let frame = screen.frame();
    let visible = screen.visibleFrame();
    let safe = screen.safeAreaInsets();
    let left = screen.auxiliaryTopLeftArea();
    let right = screen.auxiliaryTopRightArea();
    let raw_menu_height =
        ((frame.origin.y + frame.size.height) - (visible.origin.y + visible.size.height)).max(0.0);
    let quartz_y = primary_top - (frame.origin.y + frame.size.height);
    let screen_key = format!(
        "x{}-y{}-w{}-h{}",
        frame.origin.x.round() as i64,
        quartz_y.round() as i64,
        frame.size.width.round() as i64,
        frame.size.height.round() as i64
    );

    let aux_left = (left.size.width > 0.5 && left.size.height > 0.5)
        .then_some((left.origin.x + left.size.width) - frame.origin.x);
    let aux_right = (right.size.width > 0.5 && right.size.height > 0.5)
        .then_some(right.origin.x - frame.origin.x);
    let previous = MEASURED_NOTCH_CUTOUTS
        .lock()
        .ok()
        .and_then(|map| map.get(&screen_key).copied());
    let is_builtin = is_builtin_macos_display_for_quartz_rect(
        frame.origin.x,
        quartz_y,
        frame.size.width,
        frame.size.height,
    );

    let (to_cache, mut layout) = resolve_notch_cutout(
        frame.size.width,
        safe.top,
        aux_left,
        aux_right,
        previous,
        is_builtin,
        raw_menu_height,
    );
    if let Some(cutout) = to_cache {
        if let Ok(mut map) = MEASURED_NOTCH_CUTOUTS.lock() {
            map.insert(screen_key, cutout);
        }
    }

    let wing = wing_width.clamp(DEFAULT_WING_WIDTH, MAX_WING_WIDTH);
    let center_offset = to_cache
        .map(|c| c.center_offset_x)
        .unwrap_or(frame.size.width / 2.0);
    let center_x = frame.origin.x + center_offset;
    let screen_top = frame.origin.y + frame.size.height;

    let (desired_width, desired_height, raw_desired_x) = if !expanded {
        let width = if layout.is_notched {
            wing * 2.0 + layout.notch_width
        } else {
            collapsed_width.max(DEFAULT_COLLAPSED_WIDTH)
        };
        let height = layout.collapsed_height();
        let x = if layout.is_notched {
            center_x - layout.notch_width / 2.0 - wing
        } else {
            center_x - width / 2.0
        };
        (width, height, x)
    } else {
        let width = EXPANDED_WIDTH;
        let max_display_height =
            (visible.size.height - 12.0).clamp(EXPANDED_MIN_HEIGHT, EXPANDED_HEIGHT);
        let height = fitted_height
            .unwrap_or(EXPANDED_HEIGHT)
            .clamp(EXPANDED_MIN_HEIGHT, max_display_height);
        let x = center_x - width / 2.0;
        (width, height, x)
    };

    let desired_origin_x = raw_desired_x
        .clamp(
            frame.origin.x,
            frame.origin.x + (frame.size.width - desired_width).max(0.0),
        )
        .round();
    let desired_origin_y = screen_top - desired_height;

    layout.camera_center = center_x - desired_origin_x;
    layout.wing_width = wing;

    // Attach as child window only while main is in a native fullscreen Space so
    // FullScreenAuxiliary pulls the overlay into the fullscreen Space.
    let should_attach = main_win.is_fullscreen().unwrap_or(false);
    let current_parent = monitor_ns.parentWindow();
    if should_attach {
        if !current_parent
            .as_deref()
            .is_some_and(|parent| std::ptr::eq(parent, main_ns))
        {
            if let Some(parent) = current_parent {
                parent.removeChildWindow(monitor_ns);
            }
            unsafe {
                main_ns.addChildWindow_ordered(monitor_ns, NSWindowOrderingMode::Above);
            }
        }
    } else if let Some(parent) = current_parent {
        parent.removeChildWindow(monitor_ns);
    }

    configure_macos_status_window_ns(monitor_ns);

    let current = monitor_ns.frame();
    if (current.origin.x - desired_origin_x).abs() >= 0.5
        || (current.origin.y - desired_origin_y).abs() >= 0.5
        || (current.size.width - desired_width).abs() >= 0.5
        || (current.size.height - desired_height).abs() >= 0.5
    {
        monitor_ns.setFrame_display(
            NSRect::new(
                NSPoint::new(desired_origin_x, desired_origin_y),
                NSSize::new(desired_width, desired_height),
            ),
            true,
        );
    }

    let should_emit = MONITOR_STATE
        .lock()
        .map(|mut state| {
            if state.last_emitted != Some(layout) {
                state.last_emitted = Some(layout);
                true
            } else {
                false
            }
        })
        .unwrap_or(true);
    if should_emit {
        let _ = monitor_win.emit_to(
            tauri::EventTarget::webview_window(MODEL_MONITOR_LABEL),
            MODEL_MONITOR_LAYOUT_EVENT,
            layout,
        );
    }

    Ok(layout)
}

#[cfg(target_os = "macos")]
fn configure_macos_status_window_ns(ns_window: &objc2_app_kit::NSWindow) {
    use objc2_app_kit::NSStatusWindowLevel;

    ns_window.setLevel(NSStatusWindowLevel);
    ns_window.setHidesOnDeactivate(false);
    ns_window.setCanHide(false);
    ns_window.setAcceptsMouseMovedEvents(true);
    ns_window.setCollectionBehavior(model_monitor_collection_behavior());
    ns_window.orderFrontRegardless();
}

#[cfg(target_os = "macos")]
fn model_monitor_collection_behavior() -> objc2_app_kit::NSWindowCollectionBehavior {
    use objc2_app_kit::NSWindowCollectionBehavior;

    NSWindowCollectionBehavior::CanJoinAllSpaces
        | NSWindowCollectionBehavior::CanJoinAllApplications
        | NSWindowCollectionBehavior::FullScreenAuxiliary
        | NSWindowCollectionBehavior::Stationary
        | NSWindowCollectionBehavior::IgnoresCycle
}

#[cfg(not(target_os = "macos"))]
fn sync_model_monitor_with_main(app: &tauri::AppHandle) -> Result<ModelMonitorLayout, String> {
    let (expanded, fitted_height, collapsed_width, wing_width) = MONITOR_STATE
        .lock()
        .map(|s| (s.expanded, s.fitted_height, s.collapsed_width, s.wing_width))
        .unwrap_or((false, None, DEFAULT_COLLAPSED_WIDTH, DEFAULT_WING_WIDTH));
    let Some(monitor_win) = app.get_webview_window(MODEL_MONITOR_LABEL) else {
        return Ok(ModelMonitorLayout::fallback_plain(
            collapsed_width,
            wing_width,
        ));
    };
    let Some(main_win) = app.get_window("main") else {
        return Ok(ModelMonitorLayout::fallback_plain(
            collapsed_width,
            wing_width,
        ));
    };
    if !main_win.is_visible().unwrap_or(true) || main_win.is_minimized().unwrap_or(false) {
        let _ = monitor_win.hide();
        return Ok(ModelMonitorLayout::fallback_plain(
            collapsed_width,
            wing_width,
        ));
    }
    let _ = monitor_win.show();
    let Some(monitor) = main_win
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| app.primary_monitor().ok().flatten())
    else {
        return Ok(ModelMonitorLayout::fallback_plain(
            collapsed_width,
            wing_width,
        ));
    };
    let scale = monitor.scale_factor();
    let width = if expanded {
        EXPANDED_WIDTH
    } else {
        collapsed_width.max(DEFAULT_COLLAPSED_WIDTH)
    };
    let height = if expanded {
        fitted_height.unwrap_or(EXPANDED_HEIGHT)
    } else {
        DEFAULT_PLAIN_HEIGHT
    };
    let _ = monitor_win.set_size(tauri::LogicalSize::new(width, height));
    let phys_w = (width * scale).round() as i32;
    let x = monitor.position().x + ((monitor.size().width as i32 - phys_w) / 2).max(0);
    let y = monitor.position().y;
    let _ = monitor_win.set_position(PhysicalPosition::new(x, y));
    let layout = ModelMonitorLayout {
        is_notched: false,
        notch_width: SIMULATED_NOTCH_WIDTH,
        notch_height: DEFAULT_PLAIN_HEIGHT,
        menu_bar_height: DEFAULT_PLAIN_HEIGHT,
        camera_center: width / 2.0,
        wing_width: wing_width.max(DEFAULT_WING_WIDTH),
    };
    let _ = monitor_win.emit_to(
        tauri::EventTarget::webview_window(MODEL_MONITOR_LABEL),
        MODEL_MONITOR_LAYOUT_EVENT,
        layout,
    );
    Ok(layout)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expanded_window_is_larger_than_default_collapsed_pill() {
        assert!(EXPANDED_WIDTH > DEFAULT_COLLAPSED_WIDTH);
        assert!(EXPANDED_HEIGHT > DEFAULT_PLAIN_HEIGHT);
    }

    #[test]
    fn fitted_height_tracks_content_without_exceeding_staging_canvas() {
        assert_eq!(fitted_expanded_height(486.0), 486.0);
        assert_eq!(fitted_expanded_height(40.0), EXPANDED_MIN_HEIGHT);
        assert_eq!(fitted_expanded_height(900.0), EXPANDED_HEIGHT);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn status_window_can_join_other_apps_fullscreen_spaces() {
        use objc2_app_kit::NSWindowCollectionBehavior;

        let behavior = model_monitor_collection_behavior();
        assert!(behavior.contains(NSWindowCollectionBehavior::CanJoinAllSpaces));
        assert!(behavior.contains(NSWindowCollectionBehavior::CanJoinAllApplications));
        assert!(behavior.contains(NSWindowCollectionBehavior::FullScreenAuxiliary));
        assert!(!behavior.intersects(
            NSWindowCollectionBehavior::Primary | NSWindowCollectionBehavior::Auxiliary
        ));
    }

    #[test]
    fn notch_cutout_resolution_matches_dsh_desktop_shell_geometry() {
        // 1) Measured physical camera housing on 14" MacBook Pro (663..848 -> exact 185pt gap, center 755.5pt, height 32pt)
        let (cached, layout) = resolve_notch_cutout(
            1512.0,
            32.0,
            Some(663.0),
            Some(848.0),
            None,
            true,
            33.0,
        );
        assert!(layout.is_notched);
        assert_eq!(layout.notch_width, 185.0);
        assert_eq!(layout.notch_height, 32.0);
        assert_eq!(cached.unwrap().center_offset_x, 755.5);

        // 2) Full-screen Space temporarily reports zero safe_top & empty auxiliary rects: retain cached cutout
        let (retained, fs_layout) =
            resolve_notch_cutout(1512.0, 0.0, None, None, cached, true, 33.0);
        assert!(fs_layout.is_notched);
        assert_eq!(fs_layout.notch_width, 185.0);
        assert_eq!(retained, cached);

        // 3) Launched directly inside a full-screen Space on built-in MacBook with >= 30pt menu bar
        let (no_cache, fallback_builtin) =
            resolve_notch_cutout(1512.0, 0.0, None, None, None, true, 33.0);
        assert!(no_cache.is_none());
        assert!(fallback_builtin.is_notched);
        assert_eq!(fallback_builtin.notch_width, FALLBACK_CAMERA_NOTCH_WIDTH);
        assert_eq!(fallback_builtin.notch_height, FALLBACK_CAMERA_NOTCH_HEIGHT);

        // 4) External 2560x1440 monitor (even with hidden menu bar raw=0.0) uses DSH's 28pt pill height
        let (_, external_layout) =
            resolve_notch_cutout(2560.0, 0.0, None, None, None, false, 0.0);
        assert!(!external_layout.is_notched);
        assert_eq!(external_layout.notch_width, SIMULATED_NOTCH_WIDTH);
        assert_eq!(external_layout.notch_height, 28.0);
    }
}
