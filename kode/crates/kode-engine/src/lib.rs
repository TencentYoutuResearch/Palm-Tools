//! Desktop engine shared by native shells. Owns the GUI-compatible command
//! surface, session transports, persistence, extension processes and feeds.
pub mod attachments;
pub mod backend_admin;
pub mod backend_install;
pub mod backend_runtime;
pub mod bridge;
pub mod cloud_deploy;
pub mod cloud_sync;
pub mod commands;
pub mod deploy;
pub mod diagnostics;
mod dispatch;
pub mod endpoints;
pub mod extensions;
pub mod host;
pub mod hosts_client;
pub mod memory;
pub mod memory_mcp;
pub mod model_usage;
pub mod palm_capture;
pub mod persistence;
pub mod plugins;
pub mod remote_workbench;
pub mod resources;
pub mod rpc;
pub mod runtime;
pub mod shared_agents;
pub mod shared_services;
pub mod shell_pty;
pub mod specops;
pub mod ssh_bridge;
pub mod state;
pub mod term_theme;
pub mod terminal_audit;
pub mod transport;
pub mod workbench_state;
pub mod workspace;

use host::AppHandle;
use kode_bridge::HookRelay;
use state::AppState;
use std::sync::Arc;

/// Initialize services once. Shell startup is responsible for PATH repair
/// before this call. A native shell may host the engine in process or connect
/// to the standalone desktop-engine RPC server.
pub fn initialize(host: &AppHandle) {
    let hook_relay = runtime::block_on(HookRelay::new()).ok();
    let hook_relay_socket = hook_relay.as_ref().map(|r| r.socket_path().to_path_buf());
    let state = AppState::new(host.clone(), hook_relay_socket);
    if let Some(relay) = hook_relay {
        let bus = Arc::clone(&state.ctx.bus);
        let core_tx = state.ctx.core_tx.clone();
        runtime::spawn(async move {
            relay.run(bus, core_tx).await;
        });
    }
    let auto_setup = std::env::var("KODE_DISABLE_AUTO_SETUP").as_deref() != Ok("1");
    if auto_setup {
        memory_mcp::install_managed_hooks(&state);
    }
    let ctx = Arc::clone(&state.protocol_ctx);
    let cloud = cloud_sync::CloudSyncManager::new(ctx.clone());
    host.manage(kode_bridge::cloud_sync::CloudSyncManager::new(ctx.clone()));
    cloud.start_saved();
    if auto_setup {
        shared_services::start_saved(state.ctx.backend_configs.read().clone());
    }
    host.manage(state);
    host.manage(cloud);
    host.manage(shell_pty::ShellPtyManager::new());
    host.manage(palm_capture::CaptureManager::default());
    cloud_sync::start_status_feed(host.clone());
    match extensions::ExtensionHost::new() {
        Ok(extension_host) => {
            extension_host.attach(host.clone());
            host.manage(extension_host);
            extensions::seed_bundled_in_background(host.clone());
            extensions::ui_feed::start(host.clone());
        }
        Err(error) => tracing::warn!(%error, "extension host unavailable"),
    }
    bridge::spawn_bridge(ctx, bridge::BridgeConfig::default());
    if let Some(mem) = memory::try_open() {
        memory::spawn_pending_watcher(mem.clone(), host.clone());
        memory::spawn_recall_aggregator(mem.clone());
        memory::spawn_sync_task(mem.clone());
        host.manage(mem);
    }
    if auto_setup {
        memory_mcp::spawn_startup_probe(host.clone());
    }
    if let Err(error) = backend_admin::resolve_pending_enabled(&host.state::<AppState>()) {
        tracing::warn!(%error, "resolve_pending_enabled failed");
    }
}

pub fn freeze(host: &AppHandle) {
    let _ = host.emit("app-quitting", ());
    host.state::<AppState>().persist.begin_quit();
}

pub fn stop_sidecars(host: &AppHandle) {
    host.state::<AppState>().specops.shutdown_all();
    if let Some(extensions) = host.try_state::<extensions::ExtensionHost>() {
        extensions.shutdown();
    }
}
