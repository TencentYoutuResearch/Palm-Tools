//! 系统级 model token 与订阅额度刘海窗口（与 DSH `desktop-shell.js` 行为完全统一）。
//!
//! 1. 单一伴随窗口跟随主窗口（`main`）所在显示器：主窗口移动到哪块屏幕，刘海就
//!    自动切到那块屏幕顶部中央；主窗口最小化或隐藏时一并隐藏；切换到其他应用时保
//!    留在主窗口所在屏幕，不跳回内置屏也不自动消失。
//! 2. 在带硬件刘海的 MacBook 屏幕上，于 AppKit 主线程直接读取 `NSScreen`
//!    `auxiliaryTopLeftArea..auxiliaryTopRightArea` 与 `safeAreaInsets.top`，把
//!    真实摄像头缺口居中留白，左右两翼对称排布在菜单栏安全区；无刘海显示器使用
//!    28pt 紧凑顶部胶条。
//! 3. 收起态按实际可见刘海尺寸精确裁剪原生窗口，悬停 HUD 临时向下扩展窗口；
//!    展开态切至 640pt 面板画布并在动画完成后按面板真实高度收紧。

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
#[cfg(target_os = "macos")]
use std::collections::HashMap;
use std::{
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, LazyLock, Mutex,
    },
    time::{Duration, Instant},
};
#[cfg(not(target_os = "macos"))]
use tauri::PhysicalPosition;
use tauri::{Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

const MODEL_MONITOR_LABEL: &str = "kode-model-monitor";
const MODEL_MONITOR_LAYOUT_EVENT: &str = "model-monitor-layout-changed";
const MODEL_MONITOR_PREFERENCES_EVENT: &str = "model-monitor-preferences-changed";
const PREFERENCES_POLL_INTERVAL: Duration = Duration::from_secs(3);
const EMBEDDED_PREFERENCES_GRACE: Duration = Duration::from_secs(15);

const DEFAULT_COLLAPSED_WIDTH: f64 = 96.0;
const DEFAULT_WING_WIDTH: f64 = 116.0;
const MIN_WING_WIDTH: f64 = 48.0;
const MAX_WING_WIDTH: f64 = 280.0;
const DEFAULT_PLAIN_HEIGHT: f64 = 28.0;
const MIN_CAMERA_NOTCH_WIDTH: f64 = 80.0;
const FALLBACK_CAMERA_NOTCH_WIDTH: f64 = 200.0;
const FALLBACK_CAMERA_NOTCH_HEIGHT: f64 = 32.0;
const EXPANDED_WIDTH: f64 = 640.0;
const EXPANDED_HEIGHT: f64 = 820.0;
const EXPANDED_MIN_HEIGHT: f64 = 120.0;
const MAX_HUD_HEIGHT: f64 = 900.0;
#[cfg(target_os = "macos")]
const FULLSCREEN_REFRESH_DELAYS_MS: [u64; 2] = [180, 720];

#[derive(Clone, Copy, Debug, PartialEq)]
struct MeasuredNotchCutout {
    width: f64,
    height: f64,
    center_offset_x: f64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelMonitorPreferences {
    pub token_island: bool,
    pub token_period: String,
}

impl Default for ModelMonitorPreferences {
    fn default() -> Self {
        Self {
            token_island: true,
            token_period: "today".into(),
        }
    }
}

impl ModelMonitorPreferences {
    fn from_document(interface: &Value) -> Self {
        Self {
            token_island: interface["tokenIsland"].as_bool().unwrap_or(true),
            token_period: interface["tokenPeriod"]
                .as_str()
                .filter(|period| valid_token_period(period))
                .unwrap_or("today")
                .into(),
        }
    }

    pub(crate) fn has_valid_period(&self) -> bool {
        valid_token_period(&self.token_period)
    }
}

fn valid_token_period(period: &str) -> bool {
    matches!(period, "today" | "month" | "all" | "follow")
}

#[derive(Default)]
struct PreferencesPatch {
    token_island: Option<bool>,
    token_period: Option<String>,
}

impl PreferencesPatch {
    fn is_empty(&self) -> bool {
        self.token_island.is_none() && self.token_period.is_none()
    }

    fn apply_to(&self, before: ModelMonitorPreferences) -> ModelMonitorPreferences {
        ModelMonitorPreferences {
            token_island: self.token_island.unwrap_or(before.token_island),
            token_period: self.token_period.clone().unwrap_or(before.token_period),
        }
    }

    fn merge(&mut self, newer: Self) {
        self.token_island = newer.token_island.or(self.token_island);
        self.token_period = newer.token_period.or(self.token_period.take());
    }
}

struct MonitorState {
    expanded: bool,
    fitted_height: Option<f64>,
    hud_height: f64,
    collapsed_width: f64,
    wing_width: f64,
    last_emitted: Option<ModelMonitorLayout>,
    preferences: ModelMonitorPreferences,
    preferences_generation: u64,
    pending_preferences: PreferencesPatch,
    embedded_preferences_until: Option<Instant>,
}

impl Default for MonitorState {
    fn default() -> Self {
        Self {
            expanded: false,
            fitted_height: None,
            hud_height: 0.0,
            collapsed_width: DEFAULT_COLLAPSED_WIDTH,
            wing_width: DEFAULT_WING_WIDTH,
            last_emitted: None,
            preferences: ModelMonitorPreferences::default(),
            preferences_generation: 0,
            pending_preferences: PreferencesPatch::default(),
            embedded_preferences_until: None,
        }
    }
}

impl MonitorState {
    fn set_expanded(&mut self, expanded: bool) {
        self.expanded = expanded && self.preferences.token_island;
        self.fitted_height = None;
        self.hud_height = 0.0;
    }

    fn set_hud_height(&mut self, height: f64) -> bool {
        let height = height.ceil().clamp(0.0, MAX_HUD_HEIGHT);
        if self.expanded || !self.preferences.token_island || self.hud_height == height {
            return false;
        }
        self.hud_height = height;
        true
    }

    fn update_preferences(&mut self, preferences: &ModelMonitorPreferences) -> Option<bool> {
        if self.preferences == *preferences {
            return None;
        }
        let visibility_changed = self.preferences.token_island != preferences.token_island;
        self.preferences = preferences.clone();
        if !preferences.token_island {
            self.set_expanded(false);
        }
        Some(visibility_changed)
    }

    fn update_from_workbench(
        &mut self,
        preferences: &ModelMonitorPreferences,
        generation: u64,
        now: Instant,
    ) -> Option<bool> {
        if self.preferences_generation != generation {
            return None;
        }
        // The embedded DSH view sends its immediate update before its HTTP PUT.
        if self
            .embedded_preferences_until
            .is_some_and(|until| now < until)
            && self.preferences != *preferences
        {
            return None;
        }
        self.embedded_preferences_until = None;
        self.update_preferences(preferences)
    }
}

static MONITOR_STATE: LazyLock<Mutex<MonitorState>> =
    LazyLock::new(|| Mutex::new(MonitorState::default()));
static PREFERENCES_SYNC: tokio::sync::Notify = tokio::sync::Notify::const_new();

#[cfg(target_os = "macos")]
#[derive(Default)]
struct NotchCutoutCache {
    by_id: HashMap<u32, MeasuredNotchCutout>,
    by_name: HashMap<String, MeasuredNotchCutout>,
}

#[cfg(target_os = "macos")]
impl NotchCutoutCache {
    fn remember(&mut self, display_id: Option<u32>, name: String, cutout: MeasuredNotchCutout) {
        if let Some(id) = display_id {
            self.by_id.insert(id, cutout);
        }
        self.by_name.insert(name, cutout);
    }

    fn get(
        &self,
        display_id: Option<u32>,
        name: impl FnOnce() -> String,
    ) -> Option<MeasuredNotchCutout> {
        match display_id {
            Some(id) => self.by_id.get(&id).copied(),
            None => self.by_name.get(&name()).copied(),
        }
    }
}

#[cfg(target_os = "macos")]
static MEASURED_NOTCH_CUTOUTS: LazyLock<Mutex<NotchCutoutCache>> =
    LazyLock::new(|| Mutex::new(NotchCutoutCache::default()));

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
            notch_width: 0.0,
            notch_height: DEFAULT_PLAIN_HEIGHT,
            menu_bar_height: DEFAULT_PLAIN_HEIGHT,
            camera_center: collapsed_width.max(DEFAULT_COLLAPSED_WIDTH) / 2.0,
            wing_width: wing_width.clamp(MIN_WING_WIDTH, MAX_WING_WIDTH),
        }
    }

    fn collapsed_window_height(self, hud_height: f64, available_height: f64) -> f64 {
        let base = self.notch_height.ceil();
        hud_height.clamp(base, available_height.max(base))
    }
}

pub fn init(app: &tauri::AppHandle) -> Result<(), String> {
    start_interface_preferences_sync(app);
    create_model_monitor(app)
}

pub fn create_model_monitor(app: &tauri::AppHandle) -> Result<(), String> {
    let coexisting = std::env::var("KODE_DISABLE_SINGLE_INSTANCE").as_deref() == Ok("1");
    if coexisting && std::env::var("KODE_MODEL_MONITOR").as_deref() != Ok("1") {
        return Ok(());
    }
    if let Ok(mut state) = MONITOR_STATE.lock() {
        state.set_expanded(false);
        state.collapsed_width = DEFAULT_COLLAPSED_WIDTH;
        state.wing_width = DEFAULT_WING_WIDTH;
        state.last_emitted = None;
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
        .accept_first_mouse(true)
        .focused(false)
        .visible(false)
        .build()
        .map_err(|error| format!("create model monitor window failed: {error}"))?
    };

    #[cfg(target_os = "macos")]
    window.on_window_event({
        let app = app.clone();
        move |event| {
            if matches!(event, tauri::WindowEvent::Destroyed) {
                macos_dismiss::stop();
                remove_model_monitor_display_observers(&app, None);
            }
        }
    });
    #[cfg(not(target_os = "macos"))]
    let _ = window.set_ignore_cursor_events(false);
    let _ = sync_model_monitor_with_main(app)?;
    install_model_monitor_main_window_listener(app);
    Ok(())
}

fn is_model_monitor_window(window: &WebviewWindow) -> bool {
    window.label() == MODEL_MONITOR_LABEL
}

#[tauri::command]
pub fn model_monitor_get_preferences(_app: tauri::AppHandle) -> ModelMonitorPreferences {
    MONITOR_STATE
        .lock()
        .map(|state| state.preferences.clone())
        .unwrap_or_default()
}

#[tauri::command]
pub fn model_monitor_set_preferences(
    app: tauri::AppHandle,
    token_island: Option<bool>,
    token_period: Option<String>,
) -> Result<ModelMonitorPreferences, String> {
    if token_period
        .as_deref()
        .is_some_and(|period| !valid_token_period(period))
    {
        return Err("invalid tokenPeriod".into());
    }
    let patch = PreferencesPatch {
        token_island,
        token_period,
    };
    if patch.is_empty() {
        return Ok(model_monitor_get_preferences(app));
    }
    let (preferences, visibility_changed) = {
        let mut state = MONITOR_STATE.lock().map_err(|error| error.to_string())?;
        let preferences = patch.apply_to(state.preferences.clone());
        state.pending_preferences.merge(patch);
        state.preferences_generation += 1;
        state.embedded_preferences_until = None;
        let visibility_changed = state.update_preferences(&preferences);
        (preferences, visibility_changed)
    };
    if let Some(visibility_changed) = visibility_changed {
        publish_preferences(&app, &preferences, visibility_changed);
    }
    PREFERENCES_SYNC.notify_one();
    Ok(preferences)
}

pub(crate) fn apply_interface_preferences(
    app: &tauri::AppHandle,
    preferences: ModelMonitorPreferences,
) {
    let visibility_changed = MONITOR_STATE.lock().ok().and_then(|mut state| {
        let visibility_changed = state.update_preferences(&preferences)?;
        state.preferences_generation += 1;
        state.embedded_preferences_until = Some(Instant::now() + EMBEDDED_PREFERENCES_GRACE);
        Some(visibility_changed)
    });
    if let Some(visibility_changed) = visibility_changed {
        publish_preferences(app, &preferences, visibility_changed);
    }
}

fn publish_preferences(
    app: &tauri::AppHandle,
    preferences: &ModelMonitorPreferences,
    visibility_changed: bool,
) {
    if visibility_changed {
        let _ = sync_model_monitor_with_main(app);
    }
    let _ = app.emit(MODEL_MONITOR_PREFERENCES_EVENT, preferences);
}

fn merge_document_preferences(value: &mut Value, preferences: &ModelMonitorPreferences) {
    if !value.is_object() {
        *value = json!({"version": 1});
    }
    let presentation = &mut value["presentation"];
    if !presentation.is_object() {
        *presentation = json!({});
    }
    let interface = &mut presentation["interface"];
    if !interface.is_object() {
        *interface = json!({});
    }
    interface["tokenIsland"] = json!(preferences.token_island);
    interface["tokenPeriod"] = json!(preferences.token_period);
}

async fn sync_interface_preferences(
    client: &reqwest::Client,
    url: &str,
    token: &str,
    pending: &PreferencesPatch,
) -> anyhow::Result<ModelMonitorPreferences> {
    for _ in 0..6 {
        let mut row: Value = client
            .get(url)
            .bearer_auth(token)
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        let interface = &row["value"]["presentation"]["interface"];
        let preferences = pending.apply_to(ModelMonitorPreferences::from_document(interface));
        if pending.is_empty()
            || (interface["tokenIsland"].as_bool() == Some(preferences.token_island)
                && interface["tokenPeriod"].as_str() == Some(preferences.token_period.as_str()))
        {
            return Ok(preferences);
        }

        merge_document_preferences(&mut row["value"], &preferences);
        let response = client
            .post(url)
            .bearer_auth(token)
            .json(&json!({"expected_revision": row["revision"], "value": row["value"]}))
            .send()
            .await?;
        let status = response.status();
        if status.is_success() {
            return Ok(preferences);
        }
        let body = response.text().await?;
        if status != reqwest::StatusCode::CONFLICT && !body.contains("configuration changed") {
            anyhow::bail!("interface preferences update failed (HTTP {status})");
        }
    }
    anyhow::bail!("shared session index changed repeatedly")
}

fn start_interface_preferences_sync(app: &tauri::AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut connection = None;
        let mut timer = tokio::time::interval(PREFERENCES_POLL_INTERVAL);
        timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tokio::select! {
                _ = timer.tick() => {},
                _ = PREFERENCES_SYNC.notified() => {},
            }
            if connection.is_none() {
                connection = kode_engine::workbench_state::connection().await.ok();
            }
            let Some((client, url, token)) = &connection else {
                continue;
            };
            let (generation, mut pending) = {
                let Ok(mut state) = MONITOR_STATE.lock() else {
                    break;
                };
                (
                    state.preferences_generation,
                    std::mem::take(&mut state.pending_preferences),
                )
            };
            match sync_interface_preferences(client, url, token, &pending).await {
                Ok(preferences) => {
                    let handle = app.clone();
                    let _ = app.run_on_main_thread(move || {
                        let visibility_changed = MONITOR_STATE.lock().ok().and_then(|mut state| {
                            state.update_from_workbench(&preferences, generation, Instant::now())
                        });
                        if let Some(visibility_changed) = visibility_changed {
                            publish_preferences(&handle, &preferences, visibility_changed);
                        }
                    });
                }
                Err(error) => {
                    if let Ok(mut state) = MONITOR_STATE.lock() {
                        pending.merge(std::mem::take(&mut state.pending_preferences));
                        state.pending_preferences = pending;
                    }
                    connection = None;
                    tracing::debug!(%error, "interface preferences sync failed");
                }
            }
        }
    });
}

fn install_model_monitor_main_window_listener(app: &tauri::AppHandle) {
    if let Some(main) = app.get_window("main") {
        let app = app.clone();
        let refresh_generation = Arc::new(AtomicU64::new(0));
        #[cfg(target_os = "macos")]
        let display_observers = ModelMonitorDisplayObserverLifetime {
            app: app.clone(),
            generation: refresh_generation.clone(),
        };
        #[cfg(target_os = "macos")]
        install_model_monitor_display_observers(&app, refresh_generation.clone());
        #[cfg(not(target_os = "macos"))]
        start_model_monitor_display_check(&app);
        main.on_window_event(move |event| {
            // The runtime owns this callback and drops its observer guard when
            // it releases the window, even during teardown without an event.
            #[cfg(target_os = "macos")]
            let _lifetime = &display_observers;
            match event {
                tauri::WindowEvent::Destroyed => {
                    refresh_generation.fetch_add(1, Ordering::AcqRel);
                    #[cfg(target_os = "macos")]
                    remove_model_monitor_display_observers(&app, Some(refresh_generation.clone()));
                    if let Some(window) = app.get_webview_window(MODEL_MONITOR_LABEL) {
                        let _ = window.close();
                    }
                }
                tauri::WindowEvent::Moved(_)
                | tauri::WindowEvent::Resized(_)
                | tauri::WindowEvent::ScaleFactorChanged { .. }
                | tauri::WindowEvent::Focused(_) => {
                    let _ = sync_model_monitor_with_main(&app);
                    schedule_model_monitors_post_transition_refresh(
                        &app,
                        refresh_generation.clone(),
                    );
                }
                _ => {}
            }
        });
    }
}

#[cfg(target_os = "macos")]
struct ModelMonitorDisplayObserverLifetime {
    app: tauri::AppHandle,
    generation: Arc<AtomicU64>,
}

#[cfg(target_os = "macos")]
impl Drop for ModelMonitorDisplayObserverLifetime {
    fn drop(&mut self) {
        remove_model_monitor_display_observers(&self.app, Some(self.generation.clone()));
    }
}

#[cfg(target_os = "macos")]
struct ModelMonitorDisplayObservers {
    generation: Arc<AtomicU64>,
    cleanup: Box<dyn FnOnce()>,
}

#[cfg(target_os = "macos")]
thread_local! {
    static MODEL_MONITOR_DISPLAY_OBSERVERS: std::cell::RefCell<Option<ModelMonitorDisplayObservers>> =
        const { std::cell::RefCell::new(None) };
}

#[cfg(target_os = "macos")]
fn remove_model_monitor_display_observers(
    app: &tauri::AppHandle,
    generation: Option<Arc<AtomicU64>>,
) {
    let _ = app.run_on_main_thread(move || {
        MODEL_MONITOR_DISPLAY_OBSERVERS.with(|observers| {
            let matches = observers.borrow().as_ref().is_some_and(|current| {
                generation
                    .as_ref()
                    .is_none_or(|generation| Arc::ptr_eq(generation, &current.generation))
            });
            if matches {
                if let Some(current) = observers.take() {
                    (current.cleanup)();
                }
            }
        });
    });
}

#[cfg(target_os = "macos")]
fn install_model_monitor_display_observers(
    app: &tauri::AppHandle,
    refresh_generation: Arc<AtomicU64>,
) {
    use objc2_app_kit::{
        NSApplicationDidChangeScreenParametersNotification, NSWorkspace,
        NSWorkspaceActiveSpaceDidChangeNotification,
    };
    use objc2_foundation::{NSNotificationCenter, NSOperationQueue};

    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if handle.get_window("main").is_none()
            || handle.get_webview_window(MODEL_MONITOR_LABEL).is_none()
        {
            return;
        }
        MODEL_MONITOR_DISPLAY_OBSERVERS.with(|cleanup| {
            if let Some(previous) = cleanup.take() {
                (previous.cleanup)();
            }
            let generation = refresh_generation.clone();
            let block = block2::RcBlock::new(
                move |_: std::ptr::NonNull<objc2_foundation::NSNotification>| {
                    let _ = sync_model_monitor_with_main(&handle);
                    schedule_model_monitors_post_transition_refresh(
                        &handle,
                        refresh_generation.clone(),
                    );
                },
            );
            let workspace_center = NSWorkspace::sharedWorkspace().notificationCenter();
            let app_center = NSNotificationCenter::defaultCenter();
            let queue = NSOperationQueue::mainQueue();
            // AppKit posts these notifications on their respective centers.
            // The main queue serializes them with window events and teardown.
            let (space, display) = unsafe {
                (
                    workspace_center.addObserverForName_object_queue_usingBlock(
                        Some(NSWorkspaceActiveSpaceDidChangeNotification),
                        None,
                        Some(&queue),
                        &block,
                    ),
                    app_center.addObserverForName_object_queue_usingBlock(
                        Some(NSApplicationDidChangeScreenParametersNotification),
                        None,
                        Some(&queue),
                        &block,
                    ),
                )
            };
            cleanup.replace(Some(ModelMonitorDisplayObservers {
                generation,
                cleanup: Box::new(move || unsafe {
                    workspace_center.removeObserver((&*space).as_ref());
                    app_center.removeObserver((&*display).as_ref());
                }),
            }));
        });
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
    width: f64,
    height: f64,
) -> Result<(), String> {
    if !is_model_monitor_window(&window) {
        return Err("model monitor hit size is only available to its own window".into());
    }
    if !width.is_finite() || !height.is_finite() {
        return Err("model monitor hit size must be finite".into());
    }
    // Metrics own the collapsed width and wing placement. Hit size adds room for the HUD.
    let changed = MONITOR_STATE
        .lock()
        .map_err(|error| error.to_string())?
        .set_hud_height(height);
    if changed {
        sync_model_monitor_with_main(window.app_handle())?;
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
        state.wing_width = wing_width.clamp(MIN_WING_WIDTH, MAX_WING_WIDTH);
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
    MONITOR_STATE
        .lock()
        .map_err(|error| error.to_string())?
        .set_expanded(expanded);
    let layout = sync_model_monitor_with_main(window.app_handle())?;
    #[cfg(not(target_os = "macos"))]
    if MONITOR_STATE.lock().is_ok_and(|state| state.expanded) {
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

#[cfg(any(target_os = "macos", test))]
fn measure_notch_cutout(
    safe_top: f64,
    left_edge: f64,
    right_edge: f64,
) -> Option<MeasuredNotchCutout> {
    let width = right_edge - left_edge;
    (width >= MIN_CAMERA_NOTCH_WIDTH).then_some(MeasuredNotchCutout {
        width,
        height: safe_top,
        center_offset_x: (left_edge + right_edge) / 2.0,
    })
}

#[cfg(any(target_os = "macos", test))]
fn resolve_notch_cutout(
    screen_width: f64,
    safe_top: Option<f64>,
    cutout: Option<MeasuredNotchCutout>,
    builtin_panel_size: Option<(f64, f64)>,
    raw_menu_bar_height: f64,
) -> ModelMonitorLayout {
    let effective_menu_height = if raw_menu_bar_height < 1.0 {
        DEFAULT_PLAIN_HEIGHT
    } else {
        raw_menu_bar_height.max(22.0)
    };
    if let Some(cutout) = cutout {
        return ModelMonitorLayout {
            is_notched: true,
            notch_width: cutout.width,
            notch_height: cutout.height.max(FALLBACK_CAMERA_NOTCH_HEIGHT),
            menu_bar_height: effective_menu_height,
            camera_center: cutout.center_offset_x,
            wing_width: DEFAULT_WING_WIDTH,
        };
    }

    // A reported zero safe inset is authoritative, even with a tall menu bar.
    // Only use the MacBook panel aspect ratio when AppKit geometry is unavailable.
    if builtin_panel_size.is_some_and(|(width, height)| match safe_top {
        Some(top) => top >= 30.0,
        None => (1.52..=1.57).contains(&(width / height)),
    }) {
        return ModelMonitorLayout {
            is_notched: true,
            notch_width: FALLBACK_CAMERA_NOTCH_WIDTH,
            notch_height: safe_top
                .unwrap_or_default()
                .max(FALLBACK_CAMERA_NOTCH_HEIGHT),
            menu_bar_height: effective_menu_height,
            camera_center: screen_width / 2.0,
            wing_width: DEFAULT_WING_WIDTH,
        };
    }

    let plain_height = if raw_menu_bar_height < 1.0 {
        DEFAULT_PLAIN_HEIGHT
    } else {
        raw_menu_bar_height.clamp(22.0, DEFAULT_PLAIN_HEIGHT)
    };
    ModelMonitorLayout {
        is_notched: false,
        notch_width: 0.0,
        notch_height: plain_height,
        menu_bar_height: effective_menu_height,
        camera_center: screen_width / 2.0,
        wing_width: DEFAULT_WING_WIDTH,
    }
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
fn macos_display_id(screen: &objc2_app_kit::NSScreen) -> Option<u32> {
    use objc2_foundation::{ns_string, NSNumber};

    let number = screen
        .deviceDescription()
        .objectForKey(ns_string!("NSScreenNumber"))?
        .downcast::<NSNumber>()
        .ok()?;
    let id = number.unsignedIntValue();
    (id != 0).then_some(id)
}

#[cfg(target_os = "macos")]
fn macos_notch_cutout(
    screen: &objc2_app_kit::NSScreen,
    safe_top: f64,
) -> Option<MeasuredNotchCutout> {
    let left = screen.auxiliaryTopLeftArea();
    let right = screen.auxiliaryTopRightArea();
    if left.size.width <= 0.5
        || left.size.height <= 0.5
        || right.size.width <= 0.5
        || right.size.height <= 0.5
    {
        return None;
    }
    let origin_x = screen.frame().origin.x;
    measure_notch_cutout(
        safe_top,
        left.origin.x + left.size.width - origin_x,
        right.origin.x - origin_x,
    )
}

#[cfg(target_os = "macos")]
fn scan_macos_notch_cutouts(screens: &objc2_foundation::NSArray<objc2_app_kit::NSScreen>) {
    let Ok(mut cache) = MEASURED_NOTCH_CUTOUTS.lock() else {
        return;
    };
    for screen in screens {
        if let Some(cutout) = macos_notch_cutout(&screen, screen.safeAreaInsets().top) {
            cache.remember(
                macos_display_id(&screen),
                screen.localizedName().to_string(),
                cutout,
            );
        }
    }
}

#[cfg(target_os = "macos")]
fn sync_model_monitor_with_main(app: &tauri::AppHandle) -> Result<ModelMonitorLayout, String> {
    let handle = app.clone();
    run_on_appkit_main_thread(app, move |mtm| {
        sync_model_monitor_on_main_thread(&handle, mtm)
    })
}

#[cfg(target_os = "macos")]
fn sync_model_monitor_on_main_thread(
    app: &tauri::AppHandle,
    mtm: objc2_foundation::MainThreadMarker,
) -> Result<ModelMonitorLayout, String> {
    use core_graphics::display::CGDisplay;
    use objc2_app_kit::{NSScreen, NSWindow, NSWindowStyleMask};
    use objc2_foundation::{NSPoint, NSRect, NSSize};

    let screens = NSScreen::screens(mtm);
    let has_safe_areas = objc2::available!(macos = 12.0);
    if has_safe_areas {
        scan_macos_notch_cutouts(&screens);
    }

    let (token_island, expanded, fitted_height, hud_height, collapsed_width, wing_width) =
        MONITOR_STATE
            .lock()
            .map(|s| {
                (
                    s.preferences.token_island,
                    s.expanded,
                    s.fitted_height,
                    s.hud_height,
                    s.collapsed_width,
                    s.wing_width,
                )
            })
            .unwrap_or((
                true,
                false,
                None,
                0.0,
                DEFAULT_COLLAPSED_WIDTH,
                DEFAULT_WING_WIDTH,
            ));
    let fallback = || ModelMonitorLayout::fallback_plain(collapsed_width, wing_width);
    let Some(monitor_win) = app.get_webview_window(MODEL_MONITOR_LABEL) else {
        macos_dismiss::stop();
        return Ok(fallback());
    };

    let monitor_raw = monitor_win
        .ns_window()
        .map_err(|error| format!("get model monitor NSWindow failed: {error}"))?;
    // SAFETY: The pointer belongs to a live Tauri window on the AppKit main thread.
    let monitor_ns: &NSWindow = unsafe { &*monitor_raw.cast() };
    if !token_island {
        macos_dismiss::stop();
        monitor_ns.orderOut(None);
        return Ok(fallback());
    }

    let Some(main_win) = app.get_window("main") else {
        macos_dismiss::stop();
        monitor_ns.orderOut(None);
        return Ok(fallback());
    };
    let main_raw = main_win
        .ns_window()
        .map_err(|error| format!("get main NSWindow failed: {error}"))?;
    // SAFETY: The pointer belongs to a live Tauri window on the AppKit main thread.
    let main_ns: &NSWindow = unsafe { &*main_raw.cast() };

    // Match DSH `desktop-shell.js`: hide the island when the owner window is hidden or minimized.
    if !main_ns.isVisible() || main_ns.isMiniaturized() {
        macos_dismiss::stop();
        monitor_ns.orderOut(None);
        if let Ok(mut state) = MONITOR_STATE.lock() {
            state.set_expanded(false);
        }
        if expanded {
            macos_dismiss::request(&monitor_win);
        }
        return Ok(fallback());
    }

    let Some(screen) = main_ns
        .screen()
        .or_else(|| NSScreen::mainScreen(mtm))
        .or_else(|| screens.firstObject())
    else {
        return Ok(fallback());
    };

    let frame = screen.frame();
    let visible = screen.visibleFrame();
    let display_id = macos_display_id(&screen);
    let raw_menu_height =
        ((frame.origin.y + frame.size.height) - (visible.origin.y + visible.size.height)).max(0.0);
    let safe_top = has_safe_areas.then(|| screen.safeAreaInsets().top);
    let cutout = safe_top
        .and_then(|top| macos_notch_cutout(&screen, top))
        .or_else(|| {
            // A full-screen Space can temporarily hide both auxiliary regions.
            if !main_ns.styleMask().contains(NSWindowStyleMask::FullScreen) {
                return None;
            }
            MEASURED_NOTCH_CUTOUTS
                .lock()
                .ok()?
                .get(display_id, || screen.localizedName().to_string())
        });
    let builtin_panel_size = display_id
        .map(CGDisplay::new)
        .filter(CGDisplay::is_builtin)
        .map(|display| {
            let size = display.screen_size();
            if size.width > 0.0 && size.height > 0.0 {
                (size.width, size.height)
            } else {
                (frame.size.width, frame.size.height)
            }
        });

    let mut layout = resolve_notch_cutout(
        frame.size.width,
        safe_top,
        cutout,
        builtin_panel_size,
        raw_menu_height,
    );

    let wing = wing_width.clamp(MIN_WING_WIDTH, MAX_WING_WIDTH);
    let center_x = frame.origin.x + layout.camera_center;
    let screen_top = frame.origin.y + frame.size.height;

    let (desired_width, desired_height, raw_desired_x) = if !expanded {
        let width = if layout.is_notched {
            wing * 2.0 + layout.notch_width
        } else {
            collapsed_width.max(DEFAULT_COLLAPSED_WIDTH)
        };
        let height = layout.collapsed_window_height(hud_height, visible.size.height);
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
        if let Some(view) = monitor_ns.contentView() {
            view.setNeedsLayout(true);
            view.layoutSubtreeIfNeeded();
        }
    }
    monitor_ns.orderFrontRegardless();
    if expanded {
        macos_dismiss::start(app);
    } else {
        macos_dismiss::stop();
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
    use objc2_app_kit::NSPopUpMenuWindowLevel;

    ns_window.setLevel(NSPopUpMenuWindowLevel);
    ns_window.setHidesOnDeactivate(false);
    ns_window.setCanHide(false);
    ns_window.setIgnoresMouseEvents(false);
    ns_window.setAcceptsMouseMovedEvents(true);
    ns_window.setCollectionBehavior(model_monitor_collection_behavior());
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

#[cfg(target_os = "macos")]
mod macos_dismiss {
    use super::{MODEL_MONITOR_LABEL, MONITOR_STATE};
    use block2::RcBlock;
    use objc2::{rc::Retained, runtime::AnyObject, MainThreadMarker};
    use objc2_app_kit::{NSEvent, NSEventMask, NSWindow};
    use objc2_foundation::{NSPoint, NSPointInRect, NSRect};
    use std::{cell::RefCell, ptr::NonNull};
    use tauri::{AppHandle, Emitter, EventTarget, Manager, WebviewWindow};

    struct MouseMonitors {
        local: Option<Retained<AnyObject>>,
        global: Option<Retained<AnyObject>>,
    }

    impl Drop for MouseMonitors {
        fn drop(&mut self) {
            for token in [&self.local, &self.global].into_iter().flatten() {
                // SAFETY: The token was returned by NSEvent on this AppKit thread.
                unsafe { NSEvent::removeMonitor(token) };
            }
        }
    }

    thread_local! {
        static MOUSE_MONITORS: RefCell<Option<MouseMonitors>> = const { RefCell::new(None) };
    }

    pub(super) fn start(app: &AppHandle) {
        MOUSE_MONITORS.with_borrow_mut(|monitors| {
            if monitors.is_some() {
                return;
            }
            let mask = NSEventMask::LeftMouseDown
                | NSEventMask::RightMouseDown
                | NSEventMask::OtherMouseDown;
            let local_app = app.clone();
            let local_handler = RcBlock::new(move |event: NonNull<NSEvent>| {
                // SAFETY: AppKit keeps the event alive for the duration of the callback.
                mouse_down(&local_app, unsafe { event.as_ref() });
                event.as_ptr()
            });
            let global_app = app.clone();
            let global_handler = RcBlock::new(move |event: NonNull<NSEvent>| {
                // SAFETY: AppKit keeps the event alive for the duration of the callback.
                mouse_down(&global_app, unsafe { event.as_ref() });
            });
            // SAFETY: The local block returns the same valid event pointer AppKit provided.
            let local = unsafe {
                NSEvent::addLocalMonitorForEventsMatchingMask_handler(mask, &local_handler)
            };
            let global =
                NSEvent::addGlobalMonitorForEventsMatchingMask_handler(mask, &global_handler);
            if local.is_none() || global.is_none() {
                tracing::warn!(
                    local = local.is_some(),
                    global = global.is_some(),
                    "model monitor mouse handler unavailable"
                );
            }
            *monitors = Some(MouseMonitors { local, global });
        });
    }

    pub(super) fn stop() {
        MOUSE_MONITORS.with_borrow_mut(|monitors| {
            monitors.take();
        });
    }

    pub(super) fn request(window: &WebviewWindow) {
        let _ = window.emit_to(
            EventTarget::webview_window(MODEL_MONITOR_LABEL),
            "model-monitor-dismiss-requested",
            (),
        );
    }

    fn mouse_down(app: &AppHandle, event: &NSEvent) {
        let Some(mtm) = MainThreadMarker::new() else {
            return;
        };
        if !MONITOR_STATE.lock().is_ok_and(|state| state.expanded) {
            return;
        }
        let Some(window) = app.get_webview_window(MODEL_MONITOR_LABEL) else {
            return;
        };
        let Ok(raw) = window.ns_window() else { return };
        // SAFETY: The pointer belongs to the live Tauri window on AppKit's main thread.
        let monitor: &NSWindow = unsafe { &*raw.cast() };
        if !monitor.isVisible() {
            return;
        }
        let target = event.window(mtm);
        let point = event.locationInWindow();
        let screen_point = target
            .as_ref()
            .map_or(point, |target| target.convertPointToScreen(point));

        // Clear corner/gutter pixels can target an underlying window. An owned AppKit
        // popup can be outside the frame altogether (e.g. WebKit's date picker).
        if should_dismiss(
            screen_point,
            monitor.frame(),
            target.is_some_and(|target| belongs_to(target, monitor)),
        ) {
            request(&window);
        }
    }

    fn belongs_to(mut target: Retained<NSWindow>, monitor: &NSWindow) -> bool {
        loop {
            if std::ptr::eq(&*target, monitor) {
                return true;
            }
            let Some(parent) = target.parentWindow().or_else(|| target.sheetParent()) else {
                return false;
            };
            target = parent;
        }
    }

    fn should_dismiss(point: NSPoint, frame: NSRect, owned_window: bool) -> bool {
        !owned_window && !NSPointInRect(point, frame)
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use objc2_foundation::NSSize;

        #[test]
        fn outside_click_excludes_clear_edges_and_native_child_windows() {
            let frame = NSRect::new(NSPoint::new(-500.0, 300.0), NSSize::new(640.0, 480.0));
            assert!(!should_dismiss(NSPoint::new(-250.0, 500.0), frame, true));
            assert!(!should_dismiss(NSPoint::new(-498.0, 302.0), frame, false));
            assert!(!should_dismiss(NSPoint::new(-180.0, 304.0), frame, false));
            assert!(!should_dismiss(NSPoint::new(170.0, 270.0), frame, true));
            assert!(should_dismiss(NSPoint::new(170.0, 270.0), frame, false));
            assert!(should_dismiss(NSPoint::new(-180.0, 299.0), frame, false));
        }
    }
}

#[cfg(not(target_os = "macos"))]
fn model_monitor_display(app: &tauri::AppHandle, main: &tauri::Window) -> Option<tauri::Monitor> {
    main.current_monitor()
        .ok()
        .flatten()
        .or_else(|| app.primary_monitor().ok().flatten())
}

#[cfg(any(not(target_os = "macos"), test))]
#[derive(Clone, Debug, PartialEq)]
struct ModelMonitorDisplay {
    name: Option<String>,
    bounds: (i32, i32, u32, u32),
    work_area: (i32, i32, u32, u32),
    scale: f64,
}

#[cfg(any(not(target_os = "macos"), test))]
fn display_changed(
    previous: &mut Option<ModelMonitorDisplay>,
    current: Option<ModelMonitorDisplay>,
) -> bool {
    let changed = *previous != current;
    *previous = current;
    changed
}

#[cfg(not(target_os = "macos"))]
fn start_model_monitor_display_check(app: &tauri::AppHandle) {
    let app = app.clone();
    let mut previous = None;
    tauri::async_runtime::spawn(async move {
        loop {
            let (complete, checked) = tokio::sync::oneshot::channel();
            let handle = app.clone();
            if app
                .run_on_main_thread(move || {
                    let Some(main) = handle.get_window("main") else {
                        return;
                    };
                    if handle.get_webview_window(MODEL_MONITOR_LABEL).is_none() {
                        return;
                    }
                    let current = model_monitor_display(&handle, &main).map(|monitor| {
                        let area = monitor.work_area();
                        ModelMonitorDisplay {
                            name: monitor.name().cloned(),
                            bounds: (
                                monitor.position().x,
                                monitor.position().y,
                                monitor.size().width,
                                monitor.size().height,
                            ),
                            work_area: (
                                area.position.x,
                                area.position.y,
                                area.size.width,
                                area.size.height,
                            ),
                            scale: monitor.scale_factor(),
                        }
                    });
                    if display_changed(&mut previous, current) {
                        let _ = sync_model_monitor_with_main(&handle);
                    }
                    let _ = complete.send(previous);
                })
                .is_err()
            {
                break;
            }
            let Ok(snapshot) = checked.await else { break };
            previous = snapshot;
            // Await each sample so a blocked UI thread never accumulates work.
            tokio::time::sleep(std::time::Duration::from_secs(5)).await;
        }
    });
}

#[cfg(not(target_os = "macos"))]
fn sync_model_monitor_with_main(app: &tauri::AppHandle) -> Result<ModelMonitorLayout, String> {
    let (token_island, expanded, fitted_height, hud_height, collapsed_width, wing_width) =
        MONITOR_STATE
            .lock()
            .map(|s| {
                (
                    s.preferences.token_island,
                    s.expanded,
                    s.fitted_height,
                    s.hud_height,
                    s.collapsed_width,
                    s.wing_width,
                )
            })
            .unwrap_or((
                true,
                false,
                None,
                0.0,
                DEFAULT_COLLAPSED_WIDTH,
                DEFAULT_WING_WIDTH,
            ));
    let Some(monitor_win) = app.get_webview_window(MODEL_MONITOR_LABEL) else {
        return Ok(ModelMonitorLayout::fallback_plain(
            collapsed_width,
            wing_width,
        ));
    };
    if !token_island {
        let _ = monitor_win.hide();
        return Ok(ModelMonitorLayout::fallback_plain(
            collapsed_width,
            wing_width,
        ));
    }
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
    let Some(monitor) = model_monitor_display(app, &main_win) else {
        return Ok(ModelMonitorLayout::fallback_plain(
            collapsed_width,
            wing_width,
        ));
    };
    let area = monitor.work_area();
    let scale = monitor.scale_factor();
    let width = if expanded {
        EXPANDED_WIDTH
    } else {
        collapsed_width.max(DEFAULT_COLLAPSED_WIDTH)
    };
    let layout = ModelMonitorLayout::fallback_plain(width, wing_width);
    let height = if expanded {
        fitted_height.unwrap_or(EXPANDED_HEIGHT)
    } else {
        layout.collapsed_window_height(hud_height, f64::from(area.size.height) / scale)
    };
    let _ = monitor_win.set_size(tauri::LogicalSize::new(width, height));
    let phys_w = (width * scale).round() as i32;
    let x = area.position.x + ((area.size.width as i32 - phys_w) / 2).max(0);
    let y = area.position.y;
    let _ = monitor_win.set_position(PhysicalPosition::new(x, y));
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
    fn display_check_detects_changes_without_a_window_event() {
        let mut display = ModelMonitorDisplay {
            name: Some("Display".into()),
            bounds: (0, 0, 1920, 1080),
            work_area: (0, 0, 1920, 1040),
            scale: 1.0,
        };
        let mut previous = Some(display.clone());
        assert!(!display_changed(&mut previous, Some(display.clone())));
        display.work_area.1 = 40;
        assert!(display_changed(&mut previous, Some(display.clone())));
        display.scale = 1.25;
        assert!(display_changed(&mut previous, Some(display)));
        assert!(display_changed(&mut previous, None));
        assert!(!display_changed(&mut previous, None));
    }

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

    #[test]
    fn collapsed_hud_extends_the_frame_without_changing_menu_geometry() {
        let mut layout =
            ModelMonitorLayout::fallback_plain(DEFAULT_COLLAPSED_WIDTH, DEFAULT_WING_WIDTH);
        for base in [28.0, 32.0] {
            layout.notch_height = base;
            layout.menu_bar_height = base;
            let mut state = MonitorState::default();
            assert_eq!(
                layout.collapsed_window_height(state.hud_height, 600.0),
                base
            );
            assert!(state.set_hud_height(95.2));
            assert!(!state.set_hud_height(95.7));
            assert_eq!(
                layout.collapsed_window_height(state.hud_height, 600.0),
                96.0
            );
            assert_eq!(layout.collapsed_window_height(state.hud_height, 70.0), 70.0);
            assert_eq!(layout.notch_height, base);
            assert_eq!(layout.menu_bar_height, base);
            assert!(state.set_hud_height(0.0));
            assert_eq!(
                layout.collapsed_window_height(state.hud_height, 600.0),
                base
            );
        }
    }

    #[test]
    fn expanded_or_disabled_islands_discard_collapsed_hud_height() {
        let mut state = MonitorState::default();
        assert!(state.set_hud_height(1000.0));
        assert_eq!(state.hud_height, MAX_HUD_HEIGHT);
        state.set_expanded(true);
        assert_eq!(state.hud_height, 0.0);
        assert!(!state.set_hud_height(120.0));
        state.set_expanded(false);
        assert_eq!(state.hud_height, 0.0);
        assert!(state.set_hud_height(120.0));
        state.update_preferences(&ModelMonitorPreferences {
            token_island: false,
            ..Default::default()
        });
        assert_eq!(state.hud_height, 0.0);
        assert!(!state.set_hud_height(120.0));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn status_window_can_join_other_apps_fullscreen_spaces() {
        use objc2_app_kit::NSWindowCollectionBehavior;

        let behavior = model_monitor_collection_behavior();
        assert!(behavior.contains(NSWindowCollectionBehavior::CanJoinAllSpaces));
        assert!(behavior.contains(NSWindowCollectionBehavior::CanJoinAllApplications));
        assert!(behavior.contains(NSWindowCollectionBehavior::FullScreenAuxiliary));
        assert!(behavior.contains(NSWindowCollectionBehavior::Stationary));
        assert!(behavior.contains(NSWindowCollectionBehavior::IgnoresCycle));
        assert!(!behavior.intersects(
            NSWindowCollectionBehavior::Primary | NSWindowCollectionBehavior::Auxiliary
        ));
    }

    #[test]
    fn measured_cutout_survives_hidden_menu_bar_and_fullscreen() {
        assert!(measure_notch_cutout(32.0, 663.0, 742.0).is_none());
        let cutout = measure_notch_cutout(29.0, 663.0, 848.0).unwrap();
        for (safe_top, menu_height) in [(29.0, 33.0), (0.0, 0.0)] {
            let layout =
                resolve_notch_cutout(1512.0, Some(safe_top), Some(cutout), None, menu_height);
            assert!(layout.is_notched);
            assert_eq!(layout.notch_width, 185.0);
            assert_eq!(layout.notch_height, 32.0);
            assert_eq!(layout.camera_center, 755.5);
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn prescanned_cutout_uses_display_identity_across_space_changes() {
        let cutout = measure_notch_cutout(32.0, 663.0, 848.0).unwrap();
        let mut cache = NotchCutoutCache::default();
        cache.remember(Some(42), "Built-in Display".into(), cutout);
        assert_eq!(
            cache.get(Some(42), || panic!("ID lookup took the name fallback")),
            Some(cutout)
        );
        assert_eq!(cache.get(Some(43), || "Built-in Display".into()), None);
        assert_eq!(cache.get(None, || "Built-in Display".into()), Some(cutout));
    }

    #[test]
    fn plain_layout_uses_compact_content_width_without_a_simulated_gap() {
        assert_eq!(MonitorState::default().collapsed_width, 96.0);
        assert_eq!(MonitorState::default().wing_width, 116.0);
        for (requested, center) in [(40.0, 48.0), (160.0, 80.0)] {
            let layout = ModelMonitorLayout::fallback_plain(requested, DEFAULT_WING_WIDTH);
            assert!(!layout.is_notched);
            assert_eq!(layout.notch_width, 0.0);
            assert_eq!(layout.camera_center, center);
            assert_eq!(layout.wing_width, 116.0);
        }
        for (requested_wing, clamped_wing) in [(24.0, 48.0), (48.0, 48.0), (73.0, 73.0), (320.0, 280.0)] {
            let layout = ModelMonitorLayout::fallback_plain(96.0, requested_wing);
            assert_eq!(layout.wing_width, clamped_wing);
            assert_eq!(requested_wing.clamp(MIN_WING_WIDTH, MAX_WING_WIDTH), clamped_wing);
        }
    }

    #[test]
    fn zero_safe_inset_overrides_menu_height_and_panel_aspect_ratio() {
        for panel in [None, Some((286.0, 179.0)), Some((302.0, 196.0))] {
            for menu_height in [0.0, 30.0, 33.0] {
                let layout = resolve_notch_cutout(1512.0, Some(0.0), None, panel, menu_height);
                assert!(!layout.is_notched);
                assert_eq!(layout.notch_width, 0.0);
                assert_eq!(layout.notch_height, 28.0);
                assert_eq!(layout.menu_bar_height, menu_height.max(28.0));
            }
        }
    }

    #[test]
    fn camera_fallback_requires_a_builtin_panel_and_evidence_of_a_notch() {
        let macbook_panel = Some((302.0, 196.0));
        for safe_top in [None, Some(32.0)] {
            let layout = resolve_notch_cutout(1512.0, safe_top, None, macbook_panel, 0.0);
            assert!(layout.is_notched);
            assert_eq!(layout.notch_width, FALLBACK_CAMERA_NOTCH_WIDTH);
            assert_eq!(layout.notch_height, FALLBACK_CAMERA_NOTCH_HEIGHT);
        }
        for panel in [None, Some((286.0, 179.0))] {
            // Use the same logical dimensions, including for an external display.
            let layout = resolve_notch_cutout(1512.0, None, None, panel, 33.0);
            assert!(!layout.is_notched);
            assert_eq!(layout.notch_width, 0.0);
            assert_eq!(layout.notch_height, 28.0);
        }
    }

    #[test]
    fn interface_preferences_normalize_legacy_values_and_serialize_in_camel_case() {
        assert_eq!(
            ModelMonitorPreferences::from_document(&Value::Null),
            ModelMonitorPreferences::default()
        );
        assert_eq!(
            ModelMonitorPreferences::from_document(
                &json!({"tokenIsland":"false","tokenPeriod":"week"})
            ),
            ModelMonitorPreferences::default()
        );
        for period in ["today", "month", "all", "follow"] {
            let wire = json!({"tokenIsland": false, "tokenPeriod": period});
            let prefs = ModelMonitorPreferences::from_document(&wire);
            assert_eq!(serde_json::to_value(&prefs).unwrap(), wire);
            assert_eq!(
                serde_json::from_value::<ModelMonitorPreferences>(wire).unwrap(),
                prefs
            );
        }
    }

    #[test]
    fn interface_preferences_merge_keeps_other_session_index_fields() {
        let mut value = json!({
            "gui": {"tabs": []},
            "presentation": {
                "agentAvatars": {"codex": "gallery/one"},
                "interface": {"tokenIsland": true, "tokenPeriod": "follow", "theme": "dark"}
            }
        });
        let mut pending = PreferencesPatch {
            token_island: Some(true),
            ..Default::default()
        };
        pending.merge(PreferencesPatch {
            token_island: Some(false),
            ..Default::default()
        });
        let preferences = pending.apply_to(ModelMonitorPreferences::from_document(
            &value["presentation"]["interface"],
        ));
        merge_document_preferences(&mut value, &preferences);
        assert_eq!(value["gui"], json!({"tabs": []}));
        assert_eq!(
            value["presentation"]["agentAvatars"],
            json!({"codex": "gallery/one"})
        );
        assert_eq!(
            value["presentation"]["interface"],
            json!({
                "tokenIsland": false, "tokenPeriod": "follow", "theme": "dark"
            })
        );
    }

    #[test]
    fn disabling_the_island_resets_expansion_until_reenabled() {
        let mut state = MonitorState {
            expanded: true,
            fitted_height: Some(480.0),
            ..Default::default()
        };
        let mut prefs = ModelMonitorPreferences {
            token_island: false,
            token_period: "month".into(),
        };
        assert_eq!(state.update_preferences(&prefs), Some(true));
        assert!(!state.expanded);
        assert_eq!(state.fitted_height, None);
        state.set_expanded(true);
        assert!(!state.expanded);
        assert_eq!(state.update_preferences(&prefs), None);
        prefs.token_period = "all".into();
        assert_eq!(state.update_preferences(&prefs), Some(false));
        prefs.token_island = true;
        assert_eq!(state.update_preferences(&prefs), Some(true));
        assert!(!state.expanded);
        state.set_expanded(true);
        assert!(state.expanded);
    }

    #[test]
    fn polling_preserves_an_embedded_update_until_it_is_saved_or_the_grace_expires() {
        let now = Instant::now();
        let previous = ModelMonitorPreferences::default();
        let embedded = ModelMonitorPreferences {
            token_island: false,
            token_period: "month".into(),
        };
        let mut state = MonitorState {
            preferences: embedded.clone(),
            preferences_generation: 1,
            embedded_preferences_until: Some(now + EMBEDDED_PREFERENCES_GRACE),
            ..Default::default()
        };
        assert_eq!(state.update_from_workbench(&previous, 0, now), None);
        assert_eq!(state.update_from_workbench(&previous, 1, now), None);
        assert_eq!(state.preferences, embedded);
        assert_eq!(state.update_from_workbench(&embedded, 1, now), None);
        assert_eq!(state.update_from_workbench(&previous, 1, now), Some(true));

        state.update_preferences(&embedded);
        state.embedded_preferences_until = Some(now + EMBEDDED_PREFERENCES_GRACE);
        assert_eq!(
            state.update_from_workbench(&previous, 1, now + EMBEDDED_PREFERENCES_GRACE),
            Some(true)
        );
    }
}
