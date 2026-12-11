//! kode-gui — Tauri 2 后端。
//!
//! 设计要点(继承 v0.1 TUI 的"极致性能 + 零渲染"初衷):
//!
//! 1. **后端会话状态**: `AppState` 持有 `HashMap<SessionId, Session>` + 每 session 的
//!    coalesce buffer(`Vec<u8>` + interval task)。session 内部仍走 `kode_core::Session`。
//!
//! 2. **字节流走 Tauri IPC Channel**(非 emit):前端 invoke 一个命令拿到 channel,
//!    后端按 ~8ms tick 把累积的 bytes 一次性 send。`cat` 大文件时 IPC 频率 ~120/s 而非 1000+/s。
//!
//! 3. **CoreEvent 桥接**: kode-core 的 PTY/jsonl 产生 CoreEvent → 后端分发:
//!    PtyBytes 走 channel(高频),PtyExited / JsonlMeta 走低频 emit(便宜)。

mod app_updates;
mod attachments;
mod backend_admin;
mod backend_install;
mod bridge;
mod cloud_deploy;
mod cloud_sync;
mod backend_runtime;
mod shared_services;
mod commands;
mod diagnostics;
mod deploy;
mod drag_paths;
mod endpoints;
mod hosts_client;
mod extensions;
mod memory;
mod memory_mcp;
mod model_monitor;
mod model_usage;
mod palm_capture;
mod persistence;
mod plugins;
mod screenshot;
mod shell_pty;
mod specops;
mod state;
mod terminal_audit;
mod term_theme;
mod transport;
mod workspace;
mod workbench_state;
mod remote_workbench;
mod resources;
mod ssh_bridge;
mod shared_agents;

// 集成测试入口(`tests/bridge_e2e.rs` 等)。生产代码请用 `run()` 启动。
#[doc(hidden)]
pub use crate::bridge::BridgeCtx;
#[doc(hidden)]
pub use crate::transport::{start_remote_tasks, LocalTransport, RemoteConfig, RemoteTransport};
#[doc(hidden)]
pub use kode_bridge::{bridge_service, build_router, build_test_ctx};

use tauri::Manager;

use std::sync::Arc;

use crate::bridge::{spawn_bridge, BridgeConfig};
use crate::state::AppState;
use kode_bridge::HookRelay;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    std::env::set_var("KODE_GUI_RUNTIME","1");
    // Logging starts in `setup`, once the app can say where its log directory is.

    // 修双击 .app 启动时 PATH 只有 launchd 最小集(`/usr/bin:/bin:...`)的问题。
    // 必须在 tauri::Builder 之前调用 —— `portable_pty::CommandBuilder` 在
    // `PtyHost::spawn` 时拿的是当前进程 env 快照,改晚了不生效。
    // 报错链路:spawn_session → PtyHost::spawn → spawn_command → "spawn child failed"
    // (子进程是 codebuddy/claude,装在 /opt/homebrew/bin / ~/.cargo/bin / ~/.local/bin
    //  这种 launchd 默认 PATH 找不到的位置)。
    let _ = fix_path_env::fix();

    // macOS 上必须关闭"长按字母弹重音字符选择器"(ApplePressAndHoldEnabled)。
    // 不关的后果:
    //   - 长按字母不会触发 keyrepeat(被 accent popup 替代)
    //   - 快速连打会丢字符(系统在前几十 ms 等"是不是要长按",按得快被吞)
    // 所有终端类应用(iTerm / Alacritty / VSCode 集成终端)都做这个。
    // 用 `defaults write` 在用户层 NSUserDefaults 写一次;Tauri / Cocoa 启动后
    // 读到 false 就不会再拦截重复键事件。
    #[cfg(target_os = "macos")]
    disable_apple_press_and_hold();

    let builder = tauri::Builder::default();
    // Isolated debug Workers use different state/config paths and opt out so
    // they can coexist on one developer machine.
    let builder = if std::env::var("KODE_DISABLE_SINGLE_INSTANCE").as_deref() == Ok("1") {
        builder
    } else {
        builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Err(error) = commands::ensure_main_window(app) {
                tracing::warn!(%error, "restore main window on second launch failed");
            }
        }))
    };
    let app = builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            match diagnostics::log_dir(app.handle()).and_then(|dir| diagnostics::init_logging(&dir).map(|guard| (dir, guard))) {
                Ok((dir, guard)) => {
                    app.manage(guard);
                    tracing::info!(dir = %dir.display(), "logging to file");
                }
                Err(error) => eprintln!("file logging unavailable: {error}"),
            }
            #[cfg(windows)]
            if let Some(window) = app.get_window("main") {
                window.set_decorations(false)?;
            }
            let handle = app.handle().clone();

            // 创建 HookRelay(Unix Domain Socket),用于接收 codebuddy/claude hook 事件。
            let hook_relay = tauri::async_runtime::block_on(HookRelay::new()).ok();
            let hook_relay_socket = hook_relay.as_ref().map(|r| r.socket_path().to_path_buf());

            let app_state = AppState::new(handle.clone(), hook_relay_socket);

            // HookRelay 需要 BridgeBus(AppState 内部创建的),所以 AppState 创建后再 spawn relay task。
            if let Some(relay) = hook_relay {
                let bus = Arc::clone(&app_state.ctx.bus);
                let core_tx = app_state.ctx.core_tx.clone();
                tauri::async_runtime::spawn(async move {
                    relay.run(bus, core_tx).await;
                });
            }
            // CodeBuddy / Claude 启动时只读取一次 hooks；必须在前端能 spawn tab 前
            // 完成注入，不能等下面延迟 800ms 的 MCP probe。
            if std::env::var("KODE_DISABLE_AUTO_SETUP").as_deref()!=Ok("1"){crate::memory_mcp::install_managed_hooks(&app_state);}
            let ctx_for_bridge = std::sync::Arc::clone(&app_state.protocol_ctx);
            let cloud_sync = crate::cloud_sync::CloudSyncManager::new(std::sync::Arc::clone(
                &app_state.protocol_ctx,
            ));
            cloud_sync.start_saved();
            crate::cloud_sync::start_status_feed(handle.clone());
            if std::env::var("KODE_DISABLE_AUTO_SETUP").as_deref()!=Ok("1"){shared_services::start_saved(app_state.ctx.backend_configs.read().clone());}
            app.manage(app_state);
            app.manage(cloud_sync);
            app.manage(shell_pty::ShellPtyManager::new());
            match extensions::ExtensionHost::new() {
                Ok(host) => {
                    host.attach(handle.clone());
                    app.manage(host);
                    extensions::seed_bundled_in_background(handle.clone());
                    extensions::ui_feed::start(handle.clone());
                }
                Err(error) => tracing::warn!(%error, "extension host unavailable"),
            }
            // Phase 9.1:启动本地协议桥(127.0.0.1:47870 默认)
            spawn_bridge(ctx_for_bridge, BridgeConfig::default());
            // M4:memory review queue —— 共享 ~/.kode-memory(env KODE_MEMORY_ROOT 可覆盖),
            // 与 CLI / MCP 子进程同一份数据;打不开就静默降级,GUI 仍能跑。
            if let Some(mem) = crate::memory::try_open() {
                crate::memory::spawn_pending_watcher(std::sync::Arc::clone(&mem), handle.clone());
                // Phase 10.13:每小时把 metrics.jsonl 的 recall_clicked 聚到 facts 表
                crate::memory::spawn_recall_aggregator(std::sync::Arc::clone(&mem));
                // Phase 10.17:启动时 git pull→reconcile 一次(去中心化跨机同步)
                crate::memory::spawn_sync_task(std::sync::Arc::clone(&mem));
                app.manage(mem);
            }
            // M4.1:启动后 800ms 检测 codebuddy MCP 配置;没配且未 dismiss 就 emit
            // banner 事件让前端弹横幅。stdio 模型下 kode 不主动 spawn server —
            // codebuddy 各 tab 自己 spawn,生命周期跟 tab 一致。
            if std::env::var("KODE_DISABLE_AUTO_SETUP").as_deref()!=Ok("1"){crate::memory_mcp::spawn_startup_probe(handle.clone());}

            // 2026-06:首次启动把 enabled==None 的 backend 按 PATH 探测落地为
            // Some(true/false)。只改 None 项,用户手改过的 Some 不动。冷快照限制下
            // 这次写盘不影响当前进程的 BackendChooser,但下次重启就只显示已安装的。
            // 失败静默降级(探测不了就保持 None = 全展示,不阻断启动)。
            if let Some(state) = app.try_state::<crate::state::AppState>() {
                if let Err(e) = crate::backend_admin::resolve_pending_enabled(&state) {
                    tracing::warn!(error = %e, "resolve_pending_enabled failed");
                }
            }
            if let Err(error) = crate::model_monitor::init(&handle) {
                tracing::warn!(%error, "model monitor window unavailable");
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            app_updates::check_app_update,
            commands::list_backends,
            commands::discover_backend_models,
            commands::list_avatar_library,
            commands::get_avatar_generation_prompt,
            commands::spawn_session,
            commands::acp_session_action,
            commands::write_input,
            commands::write_input_remote,
            commands::resize_session,
            commands::kill_session,
            commands::set_title,
            commands::get_screen_snapshot,
            commands::subscribe_session_bytes,
            commands::unsubscribe_session_bytes,
            commands::get_persisted_tabs,
            commands::save_tabs,
            commands::focus_main_window,
            commands::hide_main_window,
            commands::open_specops_window,
            commands::specops_open,
            commands::specops_init_git_workspace,
            commands::specops_close,
            commands::get_pairing_payload,
            backend_runtime::integration_action,
            backend_runtime::list_bots,
            backend_runtime::mutate_bots,
            backend_runtime::shared_runtime_sessions,
            backend_runtime::native_transcript_available,
            backend_runtime::shared_runtime_request,
            backend_runtime::shared_runtime_archive,
            backend_runtime::agent_hub_action,
            backend_runtime::shared_session_handoff,
            shared_services::setup_shared_services,
            cloud_sync::cloud_sync_status,
            cloud_sync::cloud_sync_create_pairing,
            cloud_sync::cloud_sync_activate_backend,
            cloud_sync::cloud_sync_workers,
            cloud_sync::cloud_sync_rename_worker,
            cloud_sync::cloud_sync_remove_worker,
            cloud_sync::cloud_sync_worker_inventory,
            cloud_sync::cloud_sync_worker_sessions,
            cloud_sync::cloud_sync_worker_history,
            cloud_sync::cloud_sync_worker_command,
            cloud_sync::cloud_sync_worker_backends,
            cloud_sync::cloud_sync_worker_models,
            cloud_sync::cloud_sync_worker_directories,
            cloud_sync::cloud_sync_worker_attachments,
            cloud_sync::cloud_sync_worker_create_session,
            cloud_sync::cloud_account_send_code,
            cloud_sync::cloud_account_sign_in,
            cloud_sync::cloud_account_sign_out,
            cloud_sync::cloud_account_methods,
            cloud_sync::cloud_account_linked,
            cloud_sync::cloud_palmx_start,
            cloud_sync::cloud_palmx_poll,
            cloud_sync::cloud_palmx_cancel,
            cloud_sync::cloud_palmx_unbind,
            cloud_sync::account_default_relay,
            cloud_sync::cloud_account_profile,
            cloud_sync::cloud_account_set_name,
            cloud_sync::cloud_account_devices,
            commands::fetch_remote_device_image,
            commands::get_session_cursor,
            commands::advance_session_cursor,
            palm_capture::palm_capture,
            cloud_sync::cloud_palm_sign_in,
            cloud_sync::cloud_palm_start,
            cloud_sync::cloud_palm_poll,
            cloud_sync::cloud_palm_cancel,
            cloud_deploy::deploy_cloud_sync,
            commands::get_paths_config,
            commands::set_session_cwd,
            commands::set_config_path,
            commands::get_home_dir,
            workspace::workspace_snapshot,
            workspace::workspace_edit,
            workspace::workspace_copy_text,
            endpoints::endpoint_workspace_edit,
            workspace::workspace_list_dir,
            workspace::workspace_search,
            workspace::workspace_preview_file,
            workspace::workspace_git_diff,
            workspace::workspace_git_commit_diff,
            workspace::workspace_git_commit_detail,
            workspace::workspace_git_commit_file_diff,
            commands::get_theme,
            commands::set_theme,
            commands::get_session_view,
            commands::set_session_view,
            commands::get_locale,
            commands::set_locale,
            commands::cwd_history_get,
            commands::cwd_history_push,
            commands::memory_browse_state_get,
            commands::memory_browse_state_set,
            workspace::open_path,
            workspace::reveal_path,
            commands::read_clipboard,
            attachments::upload_remote_attachments,
            attachments::paste_remote_clipboard,
            drag_paths::drag_pasteboard_paths,
            screenshot::capture_window_screenshot,
            screenshot::capture_interactive_screenshot,
            screenshot::copy_screenshot_crop,
            commands::list_sessions_for_cwd,
            model_usage::model_usage_snapshot,
            model_usage::model_quota_snapshot,
            model_usage::model_usage_agent_avatars,
            model_monitor::model_monitor_get_preferences,
            model_monitor::model_monitor_set_preferences,
            model_monitor::model_monitor_set_expanded,
            model_monitor::model_monitor_set_metrics,
            model_monitor::model_monitor_set_hit_size,
            model_monitor::model_monitor_fit_height,
            model_monitor::model_monitor_reposition,
            // M4 memory review queue
            memory::memory_list_pending,
            memory::memory_stats,
            memory::memory_review,
            memory::memory_read_fact,
            memory::memory_propose,
            // Phase 10.18:远端 memory 审核
            memory::memory_list_pending_remote,
            memory::memory_review_remote,
            memory::memory_search_remote,
            memory::memory_list_recent_remote,
            // M4.3(Phase 10.9-13)browse / detail / metrics
            memory::memory_search,
            memory::memory_read_with_backlinks,
            memory::memory_deprecate,
            memory::memory_update_scope,
            memory::memory_update_relations,
            memory::memory_bump_recall,
            memory::memory_record_relation_followed,
            memory::memory_metrics_summary,
            memory::memory_list_recent,
            memory::memory_list_scopes,
            memory::memory_sync_config,
            memory::memory_sync_config_set,
            memory::memory_sync_now,
            plugins::plugin_overview,
            plugins::plugin_config_set,
            plugins::plugin_sync_now,
            plugins::plugin_set_enabled,
            plugins::plugin_create,
            plugins::native_plugin_overview,
            // M4.1 memory MCP setup
            memory_mcp::memory_mcp_check,
            memory_mcp::memory_mcp_setup_codebuddy,
            memory_mcp::memory_mcp_setup_claude_internal,
            memory_mcp::memory_mcp_setup_backend,
            memory_mcp::memory_mcp_dismiss_prompt,
            // M4.2 kode-memory prompt 注入开关
            memory_mcp::memory_prompt_status,
            memory_mcp::memory_prompt_set_enabled,
            // 2026-06 backend 数据驱动管理
            backend_admin::detect_known_backends,
            backend_admin::backend_save,
            backend_admin::backend_delete,
            backend_admin::backend_set_enabled,
            backend_install::backend_catalog,
            backend_install::backend_install,
            backend_install::backend_configure,
            commands::list_all_backends,
            // Phase 11.4 远端 endpoint 配置
            endpoints::endpoint_list,
            endpoints::endpoint_add,
            endpoints::endpoint_remove,
            endpoints::endpoint_update_display_name,
            endpoints::endpoint_update_attachment_dir,
            endpoints::endpoint_test_connection,
            // Phase 11.5 BackendChooser 拉远端 backends + 远端 cwd 浏览
            endpoints::endpoint_get_remote_backends,
            endpoints::endpoint_discover_backend_models,
            endpoints::endpoint_fs_list,
            endpoints::endpoint_list_sessions_for_cwd,
            // 远端 tab WorkspacePanel(Files + Git)支持
            endpoints::endpoint_workspace_snapshot,
            endpoints::endpoint_workspace_list_dir,
            endpoints::endpoint_workspace_preview_file,
            endpoints::endpoint_workspace_git_diff,
            endpoints::endpoint_workspace_git_commit_diff,
            endpoints::endpoint_workspace_git_commit_detail,
            endpoints::endpoint_workspace_git_commit_file_diff,
            // 远端 Bridge 部署安装(SSH 推 tarball + 停旧 + 起新 + 取 token)
            deploy::deploy_remote_bridge,
        deploy::cancel_remote_deploy,
            // Shell PTY(工作区终端面板)
            shell_pty::spawn_shell,
            shell_pty::write_shell,
            shell_pty::resize_shell,
            shell_pty::kill_shell,
            shell_pty::subscribe_shell_bytes,
            shell_pty::unsubscribe_shell_bytes,
            shell_pty::get_shell_snapshot,
            // Extensions: install/enable/remove at runtime, backends, session views
            extensions::extension_list,
            extensions::extension_install,
            extensions::extension_uninstall,
            extensions::extension_set_enabled,
            extensions::extension_start,
            extensions::extension_restart,
            extensions::extension_logs,
            extensions::bot_notifications::take_bot_notification_clicks,
            diagnostics::diag_log,
            diagnostics::export_diagnostics,
            extensions::view::extension_view_show,
            extensions::view::extension_view_hide,
            extensions::view::extension_view_eval,
            extensions::view::extension_view_post,
            extensions::view::extension_view_show_in,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");
    // Register before the macOS launch callback, including launches from a notification.
    extensions::bot_notifications::install(app.handle());
    app.run(|app_handle, event| match event {
            // app 退出时主动停掉所有 SpecOps sidecar 子进程,避免变成孤儿残留。
            // RunEvent::Exit 在主事件循环结束、进程真正退出前触发,比依赖
            // SpecOpsManager 的 Drop 更可靠(macOS GUI 直接 exit 时 Drop 不保证跑)。
            //
            // Quitting (Cmd+Q, relaunch for an update, the last window on Windows
            // and Linux): freeze the tab list before any CLI ends with Kode.
            tauri::RunEvent::ExitRequested { code, api, .. } => {
                // macOS: closing the last window closes the window only, as in
                // VS Code. Kode stays in the Dock, the Dock icon brings the window
                // back, and nothing is frozen because Kode is not quitting. Cmd+Q
                // and Quit from the Dock menu terminate the process directly and
                // never reach this event.
                #[cfg(target_os = "macos")]
                if code.is_none() {
                    api.prevent_exit();
                    return;
                }
                #[cfg(not(target_os = "macos"))]
                let _ = (code, api);
                freeze_for_quit(app_handle);
            }
            // macOS: Cmd+W and the red button hide the main window instead of
            // destroying it, like Finder or Music. Its webview, tabs and CLI
            // sessions stay as they were; the Dock icon shows it again without
            // a reload (`ensure_main_window` finds it and restores it).
            #[cfg(target_os = "macos")]
            tauri::RunEvent::WindowEvent {
                label,
                event: tauri::WindowEvent::Resized(size),
                ..
            } if label == "main" => {
                extensions::view::on_main_window_resized(app_handle, size);
            }
            #[cfg(target_os = "macos")]
            tauri::RunEvent::WindowEvent { label, event: tauri::WindowEvent::CloseRequested { api, .. }, .. } if label == "main" => {
                api.prevent_close();
                if let Err(error) = commands::hide_main_window_handle(app_handle) {
                    tracing::warn!(target: "window", %error, "main window close requested, failed to hide");
                }
            }
            // macOS: the main window is gone and Kode keeps running. Its CLI
            // sessions and terminal shells end the way closing their tabs and
            // panels would have ended them, so nothing outlives the window.
            #[cfg(target_os = "macos")]
            tauri::RunEvent::WindowEvent { label, event: tauri::WindowEvent::Destroyed, .. } if label == "main" => {
                let app = app_handle.clone();
                tauri::async_runtime::spawn(async move {
                    commands::end_local_sessions(&app).await;
                    shell_pty::end_shells(&app).await;
                });
            }
            tauri::RunEvent::Exit => {
                let state = app_handle.state::<AppState>();
                state.persist.begin_quit();
                state.specops.shutdown_all();
                if let Some(host) = app_handle.try_state::<extensions::ExtensionHost>() {
                    host.shutdown();
                }
            }
            // macOS 点击 Dock 图标会触发 Reopen。即使 model monitor 等辅助窗口
            // 仍可见，也必须显式恢复 main；否则最小化后的主窗口不会重新出现。
            // main 已被关闭时按配置重建(见 ensure_main_window)。
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Reopen { has_visible_windows, .. } => {
                tracing::info!(target: "window", has_visible_windows, "Dock reopen: bringing the main window back");
                if let Err(error) = commands::ensure_main_window(app_handle) {
                    tracing::warn!(%error, "restore main window on Dock reopen failed");
                }
            }
            _ => {}
        });
}

/// Quitting: freeze the tab list before any CLI ends with Kode, so the next
/// launch restores the tabs open when the user quit.
fn freeze_for_quit(app_handle: &tauri::AppHandle) {
    use tauri::Emitter;
    let _ = app_handle.emit("app-quitting", ());
    app_handle.state::<AppState>().persist.begin_quit();
}

/// 关闭 macOS 长按字母重音菜单(press-and-hold accent popup)。
///
/// 不关的后果:
///   - 长按字母不会触发 keyrepeat(被 accent popup 替代)
///   - 快速连打前 ~150ms 内字符会被吞(系统在等"是不是要长按")
/// 所有终端类应用(iTerm/Alacritty/VSCode 集成终端)都做这件事。
///
/// 用 `setBool:forKey:` 写到当前 bundle 的 ApplicationDomain(NSUserDefaults
/// 查找顺序第 2 层),压住 NSGlobalDomain 的默认 YES。等价于命令行
/// `defaults write <bundle-id> ApplePressAndHoldEnabled -bool false`,但直接
/// 写进当前进程的 NSUserDefaults 缓存,无需重启,与 bundle id 无关。
///
/// **必须在 Tauri Builder 创建之前调用** —— NSWindow 建好后再改,首批按键
/// 已经走过老缓存,不生效。
///
/// 已知局限:WKWebView 的 WebContent 子进程是独立 bundle(`com.apple.WebKit.WebContent`),
/// 有自己的 NSUserDefaults 缓存,主进程写不进去。但终端区域的 keystroke
/// 大部分时序仍受主进程 NSResponder 链影响,这条修复对绝大多数场景仍生效。
/// 极端边缘场景(如某些第三方中文输入法的 IME 状态机)可能仍有 keyrepeat 问题,
/// 但那是输入法兼容性,不在这个修复范围内。
#[cfg(target_os = "macos")]
fn disable_apple_press_and_hold() {
    use objc2_foundation::{NSString, NSUserDefaults};

    let defaults = NSUserDefaults::standardUserDefaults();
    let key = NSString::from_str("ApplePressAndHoldEnabled");
    defaults.setBool_forKey(false, &key);
}
