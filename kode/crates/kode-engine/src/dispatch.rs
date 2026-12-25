//! Explicit, typed desktop RPC command allowlist.
use crate::host::AppHandle;
use crate::rpc::Connection;
use serde::de::DeserializeOwned;
use serde_json::Value;
fn arg<T: DeserializeOwned>(args: &Value, name: &str) -> Result<T, String> {
    serde_json::from_value(args.get(name).cloned().unwrap_or(Value::Null))
        .map_err(|e| format!("invalid argument {name}: {e}"))
}
fn value<T: serde::Serialize>(result: T) -> Result<Value, String> {
    serde_json::to_value(result).map_err(|e| e.to_string())
}
pub async fn invoke(
    host: &AppHandle,
    connection: &Connection,
    command: &str,
    args: Value,
) -> Result<Value, String> {
    match command {
        "integration_action"
        | "list_bots"
        | "mutate_bots"
        | "shared_runtime_sessions"
        | "shared_runtime_runtimes"
        | "native_transcript_available"
        | "shared_runtime_request"
        | "shared_runtime_archive"
        | "agent_hub_action"
        | "shared_session_handoff" => {
            backend_runtime_rpc::invoke(host, connection, command, args).await
        }
        "model_usage_snapshot" | "model_quota_snapshot" | "model_usage_agent_avatars" => {
            model_usage_rpc::invoke(host, connection, command, args).await
        }
        "diag_log" | "export_diagnostics" => {
            diagnostics_rpc::invoke(host, connection, command, args).await
        }
        "detect_known_backends" | "backend_save" | "backend_delete" | "backend_set_enabled" => {
            backend_admin_rpc::invoke(host, connection, command, args).await
        }
        "deploy_cloud_sync" => cloud_deploy_rpc::invoke(host, connection, command, args).await,
        "deploy_remote_bridge" | "cancel_remote_deploy" => {
            deploy_rpc::invoke(host, connection, command, args).await
        }
        "memory_list_pending"
        | "memory_stats"
        | "memory_review"
        | "memory_read_fact"
        | "memory_propose"
        | "memory_search"
        | "memory_read_with_backlinks"
        | "memory_deprecate"
        | "memory_update_scope"
        | "memory_update_relations"
        | "memory_verify_fact"
        | "memory_bump_recall"
        | "memory_record_relation_followed"
        | "memory_list_recent"
        | "memory_list_scopes"
        | "memory_metrics_summary"
        | "memory_sync_config"
        | "memory_sync_config_set"
        | "memory_sync_now"
        | "memory_list_pending_remote"
        | "memory_review_remote"
        | "memory_search_remote"
        | "memory_list_recent_remote" => memory_rpc::invoke(host, connection, command, args).await,
        "native_plugin_overview"
        | "plugin_set_enabled"
        | "plugin_create"
        | "plugin_overview"
        | "plugin_config_set"
        | "plugin_sync_now" => plugins_rpc::invoke(host, connection, command, args).await,
        "setup_shared_services" => {
            shared_services_rpc::invoke(host, connection, command, args).await
        }
        "fetch_remote_device_image"
        | "specops_open"
        | "specops_init_git_workspace"
        | "get_session_cursor"
        | "advance_session_cursor"
        | "specops_close"
        | "get_avatar_generation_prompt"
        | "list_avatar_library"
        | "resolve_bot_notification_avatar"
        | "list_backends"
        | "discover_backend_models"
        | "list_all_backends"
        | "spawn_session"
        | "subscribe_session_bytes"
        | "unsubscribe_session_bytes"
        | "write_input"
        | "write_input_remote"
        | "resize_session"
        | "kill_session"
        | "set_title"
        | "get_screen_snapshot"
        | "get_persisted_tabs"
        | "save_tabs"
        | "acp_session_action"
        | "get_theme"
        | "get_session_view"
        | "get_startup_mode"
        | "set_session_view"
        | "get_locale"
        | "set_locale"
        | "set_theme"
        | "memory_browse_state_get"
        | "memory_browse_state_set"
        | "get_pairing_payload"
        | "get_paths_config"
        | "set_session_cwd"
        | "set_config_path"
        | "get_home_dir"
        | "cwd_history_get"
        | "cwd_history_push"
        | "read_clipboard"
        | "list_sessions_for_cwd" => commands_rpc::invoke(host, connection, command, args).await,
        "endpoint_list"
        | "endpoint_test_connection"
        | "endpoint_add"
        | "endpoint_remove"
        | "endpoint_update_display_name"
        | "endpoint_update_attachment_dir"
        | "endpoint_get_remote_backends"
        | "endpoint_discover_backend_models"
        | "endpoint_fs_list"
        | "endpoint_list_sessions_for_cwd"
        | "endpoint_workspace_snapshot"
        | "endpoint_workspace_list_dir"
        | "endpoint_workspace_preview_file"
        | "endpoint_workspace_git_diff"
        | "endpoint_workspace_git_commit_diff"
        | "endpoint_workspace_git_commit_detail"
        | "endpoint_workspace_git_commit_file_diff"
        | "endpoint_workspace_edit" => endpoints_rpc::invoke(host, connection, command, args).await,
        "workspace_snapshot"
        | "workspace_list_dir"
        | "workspace_preview_file"
        | "workspace_git_diff"
        | "workspace_git_commit_diff"
        | "workspace_git_commit_detail"
        | "workspace_git_commit_file_diff"
        | "open_path"
        | "reveal_path"
        | "workspace_search"
        | "workspace_edit"
        | "workspace_copy_text" => workspace_rpc::invoke(host, connection, command, args).await,
        "backend_catalog" | "backend_install" | "backend_configure" => {
            backend_install_rpc::invoke(host, connection, command, args).await
        }
        "spawn_shell"
        | "write_shell"
        | "resize_shell"
        | "kill_shell"
        | "subscribe_shell_bytes"
        | "unsubscribe_shell_bytes"
        | "get_shell_snapshot" => shell_pty_rpc::invoke(host, connection, command, args).await,
        "memory_mcp_check"
        | "memory_mcp_setup_backend"
        | "memory_mcp_setup_codebuddy"
        | "memory_mcp_setup_claude_internal"
        | "memory_mcp_dismiss_prompt"
        | "memory_prompt_status"
        | "memory_prompt_set_enabled" => {
            memory_mcp_rpc::invoke(host, connection, command, args).await
        }
        "cloud_sync_status"
        | "cloud_sync_workers"
        | "cloud_sync_rename_worker"
        | "cloud_sync_remove_worker"
        | "cloud_sync_bindings"
        | "cloud_sync_revoke_binding"
        | "cloud_sync_worker_inventory"
        | "cloud_sync_worker_sessions"
        | "cloud_sync_worker_history"
        | "cloud_sync_worker_command"
        | "cloud_sync_worker_backends"
        | "cloud_sync_worker_models"
        | "cloud_sync_worker_directories"
        | "cloud_sync_worker_attachments"
        | "cloud_sync_worker_create_session"
        | "cloud_sync_create_pairing"
        | "cloud_sync_activate_backend"
        | "cloud_account_send_code"
        | "cloud_account_sign_in"
        | "cloud_account_sign_out"
        | "cloud_account_methods"
        | "cloud_account_linked"
        | "cloud_palmx_start"
        | "cloud_palmx_poll"
        | "cloud_palmx_cancel"
        | "account_default_relay"
        | "cloud_account_profile"
        | "cloud_account_set_name"
        | "cloud_palm_sign_in"
        | "cloud_palm_start"
        | "cloud_palm_poll"
        | "cloud_palm_cancel"
        | "cloud_palmx_unbind"
        | "cloud_account_devices" => cloud_sync_rpc::invoke(host, connection, command, args).await,
        "upload_remote_attachments" | "paste_remote_clipboard" => {
            attachments_rpc::invoke(host, connection, command, args).await
        }
        "extension_list"
        | "extension_install"
        | "extension_uninstall"
        | "extension_set_enabled"
        | "extension_start"
        | "extension_restart"
        | "extension_logs" => extensions_rpc::invoke(host, connection, command, args).await,
        "prepare_palm_capture" => value(
            crate::palm_capture::prepare_palm_capture(
                host.clone(),
                arg(&args, "serverUrl")?,
                arg(&args, "appId")?,
                arg(&args, "sdkOrigin")?,
                arg(&args, "locale")?,
            )
            .await?,
        ),
        "finish_palm_capture" => {
            value(crate::palm_capture::finish_palm_capture(host.clone(), arg(&args, "id")?).await?)
        }
        "extension_resolve_view" => value(
            crate::extensions::extension_resolve_view(
                host.clone(),
                arg(&args, "extension")?,
                arg(&args, "view")?,
            )
            .await?,
        ),
        _ => Err(format!("unsupported engine command: {command}")),
    }
}

mod backend_runtime_rpc {
    use super::*;
    #[allow(unused_imports)]
    use crate::{
        backend_runtime::*, cloud_sync::CloudSyncManager, memory::MemoryHandle,
        shell_pty::ShellPtyManager, state::AppState,
    };
    #[allow(unused_imports)]
    use kode_core::{EndpointId, SessionId};
    #[allow(unused_imports)]
    use std::sync::Arc;
    #[allow(unused_variables)]
    pub async fn invoke(
        host: &AppHandle,
        connection: &Connection,
        command: &str,
        args: Value,
    ) -> Result<Value, String> {
        match command {
            "integration_action" => {
                value(integration_action(arg(&args, "action")?, arg(&args, "payload")?).await?)
            }
            "list_bots" => value(list_bots().await?),
            "mutate_bots" => value(mutate_bots(arg(&args, "change")?).await?),
            "shared_runtime_sessions" => value(shared_runtime_sessions(args["liveOnly"].as_bool().unwrap_or(false), args["recoveryId"].as_str()).await?),
            "shared_runtime_runtimes" => shared_runtime_runtimes().await,
            "native_transcript_available" => value(
                native_transcript_available(
                    arg(&args, "backendKey")?,
                    arg(&args, "sessionId")?,
                    arg(&args, "cwd")?,
                )
                .await?,
            ),
            "shared_runtime_request" => value(
                shared_runtime_request(
                    arg(&args, "runtime")?,
                    arg(&args, "kind")?,
                    arg(&args, "payload")?,
                )
                .await?,
            ),
            "shared_runtime_archive" => value(shared_runtime_archive(arg(&args, "id")?).await?),
            "agent_hub_action" => value(agent_hub_action(arg(&args, "payload")?).await?),
            "shared_session_handoff" => {
                value(shared_session_handoff(arg(&args, "payload")?).await?)
            }
            _ => unreachable!(),
        }
    }
}

mod model_usage_rpc {
    use super::*;
    #[allow(unused_imports)]
    use crate::{
        cloud_sync::CloudSyncManager, memory::MemoryHandle, model_usage::*,
        shell_pty::ShellPtyManager, state::AppState,
    };
    #[allow(unused_imports)]
    use kode_core::{EndpointId, SessionId};
    #[allow(unused_imports)]
    use std::sync::Arc;
    #[allow(unused_variables)]
    pub async fn invoke(
        host: &AppHandle,
        connection: &Connection,
        command: &str,
        args: Value,
    ) -> Result<Value, String> {
        match command {
            "model_usage_snapshot" => value(
                model_usage_snapshot(
                    host,
                    arg(&args, "period")?,
                    arg(&args, "sinceMs")?,
                    arg(&args, "untilMs")?,
                )
                .await?,
            ),
            "model_quota_snapshot" => value(model_quota_snapshot(host, arg(&args, "force")?).await?),
            "model_usage_agent_avatars" => value(model_usage_agent_avatars().await),
            _ => unreachable!(),
        }
    }
}

mod diagnostics_rpc {
    use super::*;
    #[allow(unused_imports)]
    use crate::{
        cloud_sync::CloudSyncManager, diagnostics::*, memory::MemoryHandle,
        shell_pty::ShellPtyManager, state::AppState,
    };
    #[allow(unused_imports)]
    use kode_core::{EndpointId, SessionId};
    #[allow(unused_imports)]
    use std::sync::Arc;
    #[allow(unused_variables)]
    pub async fn invoke(
        host: &AppHandle,
        connection: &Connection,
        command: &str,
        args: Value,
    ) -> Result<Value, String> {
        match command {
            "diag_log" => value(diag_log(arg(&args, "lines")?)),
            "export_diagnostics" => value(
                export_diagnostics(host.clone(), arg(&args, "path")?, arg(&args, "context")?)
                    .await?,
            ),
            _ => unreachable!(),
        }
    }
}

mod backend_admin_rpc {
    use super::*;
    #[allow(unused_imports)]
    use crate::{
        backend_admin::*, cloud_sync::CloudSyncManager, memory::MemoryHandle,
        shell_pty::ShellPtyManager, state::AppState,
    };
    #[allow(unused_imports)]
    use kode_core::{EndpointId, SessionId};
    #[allow(unused_imports)]
    use std::sync::Arc;
    #[allow(unused_variables)]
    pub async fn invoke(
        host: &AppHandle,
        connection: &Connection,
        command: &str,
        args: Value,
    ) -> Result<Value, String> {
        match command {
            "detect_known_backends" => value(detect_known_backends(host.require::<AppState>()?)),
            "backend_save" => value(
                backend_save(
                    arg(&args, "request")?,
                    host.clone(),
                    host.require::<AppState>()?,
                )
                .await?,
            ),
            "backend_delete" => value(
                backend_delete(
                    arg(&args, "key")?,
                    host.clone(),
                    host.require::<AppState>()?,
                )
                .await?,
            ),
            "backend_set_enabled" => value(
                backend_set_enabled(
                    arg(&args, "key")?,
                    arg(&args, "enabled")?,
                    host.clone(),
                    host.require::<AppState>()?,
                )
                .await?,
            ),
            _ => unreachable!(),
        }
    }
}

mod cloud_deploy_rpc {
    use super::*;
    #[allow(unused_imports)]
    use crate::{
        cloud_deploy::*, cloud_sync::CloudSyncManager, memory::MemoryHandle,
        shell_pty::ShellPtyManager, state::AppState,
    };
    #[allow(unused_imports)]
    use kode_core::{EndpointId, SessionId};
    #[allow(unused_imports)]
    use std::sync::Arc;
    #[allow(unused_variables)]
    pub async fn invoke(
        host: &AppHandle,
        connection: &Connection,
        command: &str,
        args: Value,
    ) -> Result<Value, String> {
        match command {
            "deploy_cloud_sync" => value(
                deploy_cloud_sync(
                    arg(&args, "req")?,
                    host.require::<CloudSyncManager>()?,
                    host.clone(),
                )
                .await?,
            ),
            _ => unreachable!(),
        }
    }
}

mod deploy_rpc {
    use super::*;
    #[allow(unused_imports)]
    use crate::{
        cloud_sync::CloudSyncManager, deploy::*, memory::MemoryHandle, shell_pty::ShellPtyManager,
        state::AppState,
    };
    #[allow(unused_imports)]
    use kode_core::{EndpointId, SessionId};
    #[allow(unused_imports)]
    use std::sync::Arc;
    #[allow(unused_variables)]
    pub async fn invoke(
        host: &AppHandle,
        connection: &Connection,
        command: &str,
        args: Value,
    ) -> Result<Value, String> {
        match command {
            "deploy_remote_bridge" => {
                value(deploy_remote_bridge(arg(&args, "req")?, host.clone()).await?)
            }
            "cancel_remote_deploy" => value(cancel_remote_deploy(arg(&args, "jobId")?).await?),
            _ => unreachable!(),
        }
    }
}

mod memory_rpc {
    use super::*;
    #[allow(unused_imports)]
    use crate::{
        cloud_sync::CloudSyncManager, memory::MemoryHandle, memory::*, shell_pty::ShellPtyManager,
        state::AppState,
    };
    #[allow(unused_imports)]
    use kode_core::{EndpointId, SessionId};
    #[allow(unused_imports)]
    use std::sync::Arc;
    #[allow(unused_variables)]
    pub async fn invoke(
        host: &AppHandle,
        connection: &Connection,
        command: &str,
        args: Value,
    ) -> Result<Value, String> {
        match command {
            "memory_list_pending" => {
                value(memory_list_pending(host.require::<Arc<MemoryHandle>>()?).await?)
            }
            "memory_stats" => value(memory_stats(host.require::<Arc<MemoryHandle>>()?).await?),
            "memory_review" => value(
                memory_review(
                    host.require::<Arc<MemoryHandle>>()?,
                    host.clone(),
                    arg(&args, "id")?,
                    arg(&args, "verdict")?,
                )
                .await?,
            ),
            "memory_read_fact" => value(
                memory_read_fact(host.require::<Arc<MemoryHandle>>()?, arg(&args, "id")?).await?,
            ),
            "memory_propose" => value(
                memory_propose(
                    host.require::<Arc<MemoryHandle>>()?,
                    host.clone(),
                    arg(&args, "args")?,
                )
                .await?,
            ),
            "memory_search" => value(
                memory_search(host.require::<Arc<MemoryHandle>>()?, arg(&args, "args")?).await?,
            ),
            "memory_read_with_backlinks" => value(
                memory_read_with_backlinks(host.require::<Arc<MemoryHandle>>()?, arg(&args, "id")?)
                    .await?,
            ),
            "memory_deprecate" => value(
                memory_deprecate(
                    host.require::<Arc<MemoryHandle>>()?,
                    arg(&args, "id")?,
                    arg(&args, "reason")?,
                )
                .await?,
            ),
            "memory_update_scope" => value(
                memory_update_scope(
                    host.require::<Arc<MemoryHandle>>()?,
                    arg(&args, "id")?,
                    arg(&args, "scope")?,
                )
                .await?,
            ),
            "memory_update_relations" => value(
                memory_update_relations(
                    host.require::<Arc<MemoryHandle>>()?,
                    arg(&args, "id")?,
                    arg(&args, "related")?,
                    arg(&args, "contradicts")?,
                )
                .await?,
            ),
            "memory_verify_fact" => value(
                memory_verify_fact(host.require::<Arc<MemoryHandle>>()?, arg(&args, "id")?).await?,
            ),
            "memory_bump_recall" => value(
                memory_bump_recall(
                    host.require::<Arc<MemoryHandle>>()?,
                    arg(&args, "id")?,
                    arg(&args, "query")?,
                )
                .await?,
            ),
            "memory_record_relation_followed" => value(
                memory_record_relation_followed(
                    host.require::<Arc<MemoryHandle>>()?,
                    arg(&args, "fromId")?,
                    arg(&args, "toId")?,
                )
                .await?,
            ),
            "memory_list_recent" => value(
                memory_list_recent(
                    host.require::<Arc<MemoryHandle>>()?,
                    arg(&args, "scope")?,
                    arg(&args, "sinceHours")?,
                    arg(&args, "limit")?,
                )
                .await?,
            ),
            "memory_list_scopes" => {
                value(memory_list_scopes(host.require::<Arc<MemoryHandle>>()?).await?)
            }
            "memory_metrics_summary" => {
                value(memory_metrics_summary(host.require::<Arc<MemoryHandle>>()?).await?)
            }
            "memory_sync_config" => {
                value(memory_sync_config(host.require::<Arc<MemoryHandle>>()?).await?)
            }
            "memory_sync_config_set" => value(
                memory_sync_config_set(host.require::<Arc<MemoryHandle>>()?, arg(&args, "args")?)
                    .await?,
            ),
            "memory_sync_now" => value(
                memory_sync_now(host.require::<Arc<MemoryHandle>>()?, arg(&args, "args")?).await?,
            ),
            "memory_list_pending_remote" => {
                value(memory_list_pending_remote(arg(&args, "endpointId")?).await?)
            }
            "memory_review_remote" => value(
                memory_review_remote(
                    arg(&args, "endpointId")?,
                    arg(&args, "id")?,
                    arg(&args, "verdict")?,
                )
                .await?,
            ),
            "memory_search_remote" => value(
                memory_search_remote(
                    arg(&args, "endpointId")?,
                    arg(&args, "query")?,
                    arg(&args, "scope")?,
                    arg(&args, "topK")?,
                )
                .await?,
            ),
            "memory_list_recent_remote" => value(
                memory_list_recent_remote(
                    arg(&args, "endpointId")?,
                    arg(&args, "scope")?,
                    arg(&args, "limit")?,
                )
                .await?,
            ),
            _ => unreachable!(),
        }
    }
}

mod plugins_rpc {
    use super::*;
    #[allow(unused_imports)]
    use crate::{
        cloud_sync::CloudSyncManager, memory::MemoryHandle, plugins::*, shell_pty::ShellPtyManager,
        state::AppState,
    };
    #[allow(unused_imports)]
    use kode_core::{EndpointId, SessionId};
    #[allow(unused_imports)]
    use std::sync::Arc;
    #[allow(unused_variables)]
    pub async fn invoke(
        host: &AppHandle,
        connection: &Connection,
        command: &str,
        args: Value,
    ) -> Result<Value, String> {
        match command {
            "native_plugin_overview" => value(native_plugin_overview().await?),
            "plugin_set_enabled" => value(plugin_set_enabled(
                arg(&args, "name")?,
                arg(&args, "enabled")?,
            )?),
            "plugin_create" => value(plugin_create(
                arg(&args, "name")?,
                arg(&args, "description")?,
            )?),
            "plugin_overview" => value(plugin_overview()?),
            "plugin_config_set" => value(plugin_config_set(arg(&args, "args")?)?),
            "plugin_sync_now" => value(plugin_sync_now().await?),
            _ => unreachable!(),
        }
    }
}

mod shared_services_rpc {
    use super::*;
    #[allow(unused_imports)]
    use crate::{
        cloud_sync::CloudSyncManager, memory::MemoryHandle, shared_services::*,
        shell_pty::ShellPtyManager, state::AppState,
    };
    #[allow(unused_imports)]
    use kode_core::{EndpointId, SessionId};
    #[allow(unused_imports)]
    use std::sync::Arc;
    #[allow(unused_variables)]
    pub async fn invoke(
        host: &AppHandle,
        connection: &Connection,
        command: &str,
        args: Value,
    ) -> Result<Value, String> {
        match command {
            "setup_shared_services" => {
                value(setup_shared_services(host.require::<crate::state::AppState>()?).await?)
            }
            _ => unreachable!(),
        }
    }
}

mod commands_rpc {
    use super::*;
    #[allow(unused_imports)]
    use crate::{
        cloud_sync::CloudSyncManager, commands::*, memory::MemoryHandle,
        shell_pty::ShellPtyManager, state::AppState,
    };
    #[allow(unused_imports)]
    use kode_core::{EndpointId, SessionId};
    #[allow(unused_imports)]
    use std::sync::Arc;
    #[allow(unused_variables)]
    pub async fn invoke(
        host: &AppHandle,
        connection: &Connection,
        command: &str,
        args: Value,
    ) -> Result<Value, String> {
        match command {
            "fetch_remote_device_image" => value(
                fetch_remote_device_image(
                    arg(&args, "deviceId")?,
                    arg(&args, "imageId")?,
                    host.require::<kode_bridge::cloud_sync::CloudSyncManager>()?,
                )
                .await?,
            ),
            "specops_open" => {
                value(specops_open(arg(&args, "workspace")?, host.require::<AppState>()?).await?)
            }
            "specops_init_git_workspace" => {
                value(specops_init_git_workspace(arg(&args, "workspace")?).await?)
            }
            "get_session_cursor" => value(
                get_session_cursor(arg(&args, "sessionId")?, host.require::<AppState>()?).await?,
            ),
            "advance_session_cursor" => value(
                advance_session_cursor(
                    arg(&args, "sessionId")?,
                    arg(&args, "seen")?,
                    arg(&args, "noted")?,
                    host.require::<AppState>()?,
                )
                .await?,
            ),
            "specops_close" => {
                value(specops_close(arg(&args, "workspace")?, host.require::<AppState>()?).await?)
            }
            "get_avatar_generation_prompt" => {
                value(get_avatar_generation_prompt(arg(&args, "locale")?)?)
            }
            "list_avatar_library" => value(list_avatar_library()),
            "resolve_bot_notification_avatar" => {
                let avatar = args["avatar"].as_str().or_else(|| args["id"].as_str());
                value(avatar.and_then(resolve_bot_notification_avatar))
            }
            "list_backends" => value(list_backends(host.require::<AppState>()?).await?),
            "discover_backend_models" => value(
                discover_backend_models(
                    arg(&args, "backendKey")?,
                    arg(&args, "force")?,
                    host.require::<AppState>()?,
                )
                .await?,
            ),
            "list_all_backends" => value(list_all_backends(host.require::<AppState>()?).await?),
            "spawn_session" => value(
                spawn_session(
                    arg(&args, "backendKey")?,
                    arg(&args, "cols")?,
                    arg(&args, "rows")?,
                    arg(&args, "cwd")?,
                    arg(&args, "resumeSessionId")?,
                    arg(&args, "permissionMode")?,
                    arg(&args, "model")?,
                    arg(&args, "endpointId")?,
                    arg(&args, "termTheme")?,
                    arg(&args, "transportKind")?,
                    arg(&args, "systemPrompt")?,
                    arg(&args, "autoName")?,
                    host.require::<Arc<MemoryHandle>>()?,
                    host.require::<AppState>()?,
                )
                .await?,
            ),
            "subscribe_session_bytes" => value(
                subscribe_session_bytes(
                    arg(&args, "id")?,
                    connection.bytes_channel(arg(&args, "onBytes")?),
                    arg(&args, "subscriptionId")?,
                    host.require::<AppState>()?,
                )
                .await?,
            ),
            "unsubscribe_session_bytes" => value(
                unsubscribe_session_bytes(
                    arg(&args, "id")?,
                    arg(&args, "subscriptionId")?,
                    host.require::<AppState>()?,
                )
                .await?,
            ),
            "write_input" => value(write_input(
                arg(&args, "id")?,
                arg(&args, "bytes")?,
                host.require::<AppState>()?,
            )?),
            "write_input_remote" => value(
                write_input_remote(
                    arg(&args, "id")?,
                    arg(&args, "bytes")?,
                    arg(&args, "endpointId")?,
                    host.require::<AppState>()?,
                )
                .await?,
            ),
            "resize_session" => value(
                resize_session(
                    arg(&args, "id")?,
                    arg(&args, "cols")?,
                    arg(&args, "rows")?,
                    arg(&args, "endpointId")?,
                    host.require::<AppState>()?,
                )
                .await?,
            ),
            "kill_session" => value(
                kill_session(
                    arg(&args, "id")?,
                    arg(&args, "endpointId")?,
                    host.require::<AppState>()?,
                )
                .await?,
            ),
            "set_title" => value(
                set_title(
                    arg(&args, "id")?,
                    arg(&args, "title")?,
                    arg(&args, "endpointId")?,
                    host.require::<AppState>()?,
                )
                .await?,
            ),
            "get_screen_snapshot" => {
                value(get_screen_snapshot(arg(&args, "id")?, host.require::<AppState>()?).await?)
            }
            "get_persisted_tabs" => value(get_persisted_tabs().await),
            "save_tabs" => value(save_tabs(arg(&args, "tabs")?, host.require::<AppState>()?)?),
            "acp_session_action" => value(
                acp_session_action(
                    arg(&args, "id")?,
                    arg(&args, "action")?,
                    arg(&args, "payload")?,
                    host.require::<AppState>()?,
                )
                .await?,
            ),
            "get_theme" => value(get_theme()),
            "get_session_view" => value(get_session_view()),
            "get_startup_mode" => value(get_startup_mode()),
            "set_session_view" => value(set_session_view(
                arg(&args, "mode")?,
                host.require::<AppState>()?,
            )?),
            "get_locale" => value(get_locale()),
            "set_locale" => value(set_locale(
                host.clone(),
                arg(&args, "locale")?,
                host.require::<AppState>()?,
            )?),
            "set_theme" => value(set_theme(
                host.clone(),
                arg(&args, "theme")?,
                host.require::<AppState>()?,
            )?),
            "memory_browse_state_get" => {
                value(memory_browse_state_get(host.require::<AppState>()?)?)
            }
            "memory_browse_state_set" => value(memory_browse_state_set(
                arg(&args, "next")?,
                host.require::<AppState>()?,
            )?),
            "get_pairing_payload" => value(get_pairing_payload(host.require::<AppState>()?)),
            "get_paths_config" => value(get_paths_config(host.require::<AppState>()?)),
            "set_session_cwd" => value(set_session_cwd(
                arg(&args, "path")?,
                host.require::<AppState>()?,
            )?),
            "set_config_path" => value(set_config_path(
                arg(&args, "path")?,
                host.require::<AppState>()?,
            )?),
            "get_home_dir" => value(get_home_dir()),
            "cwd_history_get" => value(cwd_history_get(arg(&args, "bucket")?).await?),
            "cwd_history_push" => {
                value(cwd_history_push(arg(&args, "bucket")?, arg(&args, "cwd")?).await?)
            }
            "read_clipboard" => value(read_clipboard()),
            "list_sessions_for_cwd" => value(
                list_sessions_for_cwd(
                    arg(&args, "backendKey")?,
                    arg(&args, "cwd")?,
                    host.require::<AppState>()?,
                    arg(&args, "offset")?,
                    arg(&args, "limit")?,
                )
                .await?,
            ),
            _ => unreachable!(),
        }
    }
}

mod endpoints_rpc {
    use super::*;
    #[allow(unused_imports)]
    use crate::{
        cloud_sync::CloudSyncManager, endpoints::*, memory::MemoryHandle,
        shell_pty::ShellPtyManager, state::AppState,
    };
    #[allow(unused_imports)]
    use kode_core::{EndpointId, SessionId};
    #[allow(unused_imports)]
    use std::sync::Arc;
    #[allow(unused_variables)]
    pub async fn invoke(
        host: &AppHandle,
        connection: &Connection,
        command: &str,
        args: Value,
    ) -> Result<Value, String> {
        match command {
            "endpoint_list" => value(endpoint_list(host.require::<AppState>()?).await?),
            "endpoint_test_connection" => value(
                endpoint_test_connection(
                    arg(&args, "baseUrl")?,
                    arg(&args, "token")?,
                    arg(&args, "sshHost")?,
                    arg(&args, "sshPort")?,
                    arg(&args, "sshRemotePort")?,
                )
                .await,
            ),
            "endpoint_add" => {
                value(endpoint_add(arg(&args, "req")?, host.require::<AppState>()?).await?)
            }
            "endpoint_remove" => {
                value(endpoint_remove(arg(&args, "id")?, host.require::<AppState>()?).await?)
            }
            "endpoint_update_display_name" => value(
                endpoint_update_display_name(arg(&args, "id")?, arg(&args, "displayName")?).await?,
            ),
            "endpoint_update_attachment_dir" => value(
                endpoint_update_attachment_dir(arg(&args, "id")?, arg(&args, "attachmentDir")?)
                    .await?,
            ),
            "endpoint_get_remote_backends" => value(
                endpoint_get_remote_backends(arg(&args, "id")?, host.require::<AppState>()?)
                    .await?,
            ),
            "endpoint_discover_backend_models" => value(
                endpoint_discover_backend_models(
                    arg(&args, "id")?,
                    arg(&args, "backendKey")?,
                    host.require::<AppState>()?,
                )
                .await?,
            ),
            "endpoint_fs_list" => value(
                endpoint_fs_list(
                    arg(&args, "id")?,
                    arg(&args, "path")?,
                    arg(&args, "showHidden")?,
                    host.require::<AppState>()?,
                )
                .await?,
            ),
            "endpoint_list_sessions_for_cwd" => value(
                endpoint_list_sessions_for_cwd(
                    arg(&args, "id")?,
                    arg(&args, "backendKey")?,
                    arg(&args, "cwd")?,
                    arg(&args, "offset")?,
                    arg(&args, "limit")?,
                    host.require::<AppState>()?,
                )
                .await?,
            ),
            "endpoint_workspace_snapshot" => value(
                endpoint_workspace_snapshot(
                    arg(&args, "id")?,
                    arg(&args, "cwd")?,
                    arg(&args, "showHidden")?,
                    arg(&args, "commitLimit")?,
                    host.require::<AppState>()?,
                )
                .await?,
            ),
            "endpoint_workspace_list_dir" => value(
                endpoint_workspace_list_dir(
                    arg(&args, "id")?,
                    arg(&args, "path")?,
                    arg(&args, "showHidden")?,
                    host.require::<AppState>()?,
                )
                .await?,
            ),
            "endpoint_workspace_preview_file" => value(
                endpoint_workspace_preview_file(
                    arg(&args, "id")?,
                    arg(&args, "path")?,
                    host.require::<AppState>()?,
                )
                .await?,
            ),
            "endpoint_workspace_git_diff" => value(
                endpoint_workspace_git_diff(
                    arg(&args, "id")?,
                    arg(&args, "cwd")?,
                    arg(&args, "path")?,
                    arg(&args, "bucket")?,
                    host.require::<AppState>()?,
                )
                .await?,
            ),
            "endpoint_workspace_git_commit_diff" => value(
                endpoint_workspace_git_commit_diff(
                    arg(&args, "id")?,
                    arg(&args, "cwd")?,
                    arg(&args, "commit")?,
                    host.require::<AppState>()?,
                )
                .await?,
            ),
            "endpoint_workspace_git_commit_detail" => value(
                endpoint_workspace_git_commit_detail(
                    arg(&args, "id")?,
                    arg(&args, "cwd")?,
                    arg(&args, "commit")?,
                    host.require::<AppState>()?,
                )
                .await?,
            ),
            "endpoint_workspace_git_commit_file_diff" => value(
                endpoint_workspace_git_commit_file_diff(
                    arg(&args, "id")?,
                    arg(&args, "cwd")?,
                    arg(&args, "commit")?,
                    arg(&args, "path")?,
                    host.require::<AppState>()?,
                )
                .await?,
            ),
            "endpoint_workspace_edit" => value(
                endpoint_workspace_edit(
                    arg(&args, "id")?,
                    arg(&args, "request")?,
                    host.require::<AppState>()?,
                )
                .await?,
            ),
            _ => unreachable!(),
        }
    }
}

mod workspace_rpc {
    use super::*;
    #[allow(unused_imports)]
    use crate::{
        cloud_sync::CloudSyncManager, memory::MemoryHandle, shell_pty::ShellPtyManager,
        state::AppState, workspace::*,
    };
    #[allow(unused_imports)]
    use kode_core::{EndpointId, SessionId};
    #[allow(unused_imports)]
    use std::sync::Arc;
    #[allow(unused_variables)]
    pub async fn invoke(
        host: &AppHandle,
        connection: &Connection,
        command: &str,
        args: Value,
    ) -> Result<Value, String> {
        match command {
            "workspace_snapshot" => value(
                workspace_snapshot(
                    arg(&args, "cwd")?,
                    arg(&args, "showHidden")?,
                    arg(&args, "commitLimit")?,
                )
                .await?,
            ),
            "workspace_list_dir" => {
                value(workspace_list_dir(arg(&args, "path")?, arg(&args, "showHidden")?).await?)
            }
            "workspace_preview_file" => value(workspace_preview_file(arg(&args, "path")?).await?),
            "workspace_git_diff" => value(
                workspace_git_diff(
                    arg(&args, "cwd")?,
                    arg(&args, "path")?,
                    arg(&args, "bucket")?,
                )
                .await?,
            ),
            "workspace_git_commit_diff" => {
                value(workspace_git_commit_diff(arg(&args, "cwd")?, arg(&args, "commit")?).await?)
            }
            "workspace_git_commit_detail" => {
                value(workspace_git_commit_detail(arg(&args, "cwd")?, arg(&args, "commit")?).await?)
            }
            "workspace_git_commit_file_diff" => value(
                workspace_git_commit_file_diff(
                    arg(&args, "cwd")?,
                    arg(&args, "commit")?,
                    arg(&args, "path")?,
                )
                .await?,
            ),
            "open_path" => value(open_path(arg(&args, "path")?)?),
            "reveal_path" => value(reveal_path(arg(&args, "path")?)?),
            "workspace_search" => value(
                workspace_search(
                    arg(&args, "cwd")?,
                    arg(&args, "query")?,
                    arg(&args, "showHidden")?,
                )
                .await?,
            ),
            "workspace_edit" => value(workspace_edit(arg(&args, "request")?).await?),
            "workspace_copy_text" => value(workspace_copy_text(arg(&args, "text")?)?),
            _ => unreachable!(),
        }
    }
}

mod backend_install_rpc {
    use super::*;
    #[allow(unused_imports)]
    use crate::{
        backend_install::*, cloud_sync::CloudSyncManager, memory::MemoryHandle,
        shell_pty::ShellPtyManager, state::AppState,
    };
    #[allow(unused_imports)]
    use kode_core::{EndpointId, SessionId};
    #[allow(unused_imports)]
    use std::sync::Arc;
    #[allow(unused_variables)]
    pub async fn invoke(
        host: &AppHandle,
        connection: &Connection,
        command: &str,
        args: Value,
    ) -> Result<Value, String> {
        match command {
            "backend_catalog" => value(backend_catalog(host.require::<AppState>()?).await?),
            "backend_install" => value(
                backend_install(
                    arg(&args, "key")?,
                    host.clone(),
                    host.require::<AppState>()?,
                )
                .await?,
            ),
            "backend_configure" => value(
                backend_configure(
                    arg(&args, "key")?,
                    host.clone(),
                    host.require::<AppState>()?,
                )
                .await?,
            ),
            _ => unreachable!(),
        }
    }
}

mod shell_pty_rpc {
    use super::*;
    #[allow(unused_imports)]
    use crate::{
        cloud_sync::CloudSyncManager, memory::MemoryHandle, shell_pty::ShellPtyManager,
        shell_pty::*, state::AppState,
    };
    #[allow(unused_imports)]
    use kode_core::{EndpointId, SessionId};
    #[allow(unused_imports)]
    use std::sync::Arc;
    #[allow(unused_variables)]
    pub async fn invoke(
        host: &AppHandle,
        connection: &Connection,
        command: &str,
        args: Value,
    ) -> Result<Value, String> {
        match command {
            "spawn_shell" => value(
                spawn_shell(
                    arg(&args, "cwd")?,
                    arg(&args, "cols")?,
                    arg(&args, "rows")?,
                    arg(&args, "endpointId")?,
                    arg(&args, "termTheme")?,
                    host.require::<ShellPtyManager>()?,
                    host.require::<AppState>()?,
                )
                .await?,
            ),
            "write_shell" => value(
                write_shell(
                    arg(&args, "id")?,
                    arg(&args, "bytes")?,
                    arg(&args, "endpointId")?,
                    host.require::<ShellPtyManager>()?,
                    host.require::<AppState>()?,
                )
                .await?,
            ),
            "resize_shell" => value(
                resize_shell(
                    arg(&args, "id")?,
                    arg(&args, "cols")?,
                    arg(&args, "rows")?,
                    arg(&args, "endpointId")?,
                    host.require::<ShellPtyManager>()?,
                    host.require::<AppState>()?,
                )
                .await?,
            ),
            "kill_shell" => value(
                kill_shell(
                    arg(&args, "id")?,
                    arg(&args, "endpointId")?,
                    host.require::<ShellPtyManager>()?,
                    host.require::<AppState>()?,
                )
                .await?,
            ),
            "subscribe_shell_bytes" => value(
                subscribe_shell_bytes(
                    arg(&args, "id")?,
                    arg(&args, "endpointId")?,
                    connection.bytes_channel(arg(&args, "onBytes")?),
                    host.require::<ShellPtyManager>()?,
                    host.require::<AppState>()?,
                )
                .await?,
            ),
            "unsubscribe_shell_bytes" => value(unsubscribe_shell_bytes(
                arg(&args, "id")?,
                arg(&args, "endpointId")?,
                host.require::<ShellPtyManager>()?,
            )?),
            "get_shell_snapshot" => value(get_shell_snapshot(
                arg(&args, "id")?,
                host.require::<ShellPtyManager>()?,
            )?),
            _ => unreachable!(),
        }
    }
}

mod memory_mcp_rpc {
    use super::*;
    #[allow(unused_imports)]
    use crate::{
        cloud_sync::CloudSyncManager, memory::MemoryHandle, memory_mcp::*,
        shell_pty::ShellPtyManager, state::AppState,
    };
    #[allow(unused_imports)]
    use kode_core::{EndpointId, SessionId};
    #[allow(unused_imports)]
    use std::sync::Arc;
    #[allow(unused_variables)]
    pub async fn invoke(
        host: &AppHandle,
        connection: &Connection,
        command: &str,
        args: Value,
    ) -> Result<Value, String> {
        match command {
            "memory_mcp_check" => value(memory_mcp_check(host.require::<AppState>()?)?),
            "memory_mcp_setup_backend" => value(memory_mcp_setup_backend(
                arg(&args, "backendKey")?,
                host.clone(),
                host.require::<AppState>()?,
            )?),
            "memory_mcp_setup_codebuddy" => value(memory_mcp_setup_codebuddy(
                host.clone(),
                host.require::<AppState>()?,
            )?),
            "memory_mcp_setup_claude_internal" => value(memory_mcp_setup_claude_internal(
                host.clone(),
                host.require::<AppState>()?,
            )?),
            "memory_mcp_dismiss_prompt" => {
                value(memory_mcp_dismiss_prompt(host.require::<AppState>()?)?)
            }
            "memory_prompt_status" => value(memory_prompt_status()?),
            "memory_prompt_set_enabled" => value(memory_prompt_set_enabled(
                arg(&args, "enabled")?,
                host.require::<AppState>()?,
            )?),
            _ => unreachable!(),
        }
    }
}

mod cloud_sync_rpc {
    use super::*;
    #[allow(unused_imports)]
    use crate::{
        cloud_sync::CloudSyncManager, cloud_sync::*, memory::MemoryHandle,
        shell_pty::ShellPtyManager, state::AppState,
    };
    #[allow(unused_imports)]
    use kode_core::{EndpointId, SessionId};
    #[allow(unused_imports)]
    use std::sync::Arc;
    #[allow(unused_variables)]
    pub async fn invoke(
        host: &AppHandle,
        connection: &Connection,
        command: &str,
        args: Value,
    ) -> Result<Value, String> {
        match command {
            "cloud_sync_status" => {
                value(cloud_sync_status(host.require::<CloudSyncManager>()?).await?)
            }
            "cloud_sync_workers" => {
                value(cloud_sync_workers(host.require::<CloudSyncManager>()?).await?)
            }
            "cloud_sync_rename_worker" => value(
                cloud_sync_rename_worker(
                    host.require::<CloudSyncManager>()?,
                    arg(&args, "workerId")?,
                    arg(&args, "displayName")?,
                )
                .await?,
            ),
            "cloud_sync_remove_worker" => value(
                cloud_sync_remove_worker(
                    host.require::<CloudSyncManager>()?,
                    arg(&args, "workerId")?,
                )
                .await?,
            ),
            "cloud_sync_bindings" => value(
                cloud_sync_bindings(host.require::<CloudSyncManager>()?).await?,
            ),
            "cloud_sync_revoke_binding" => value(
                cloud_sync_revoke_binding(
                    host.require::<CloudSyncManager>()?,
                    arg(&args, "bindingId")?,
                )
                .await?,
            ),
            "cloud_sync_worker_inventory" => value(
                cloud_sync_worker_inventory(
                    host.require::<CloudSyncManager>()?,
                    arg(&args, "workerId")?,
                )
                .await?,
            ),
            "cloud_sync_worker_sessions" => value(
                cloud_sync_worker_sessions(
                    host.require::<CloudSyncManager>()?,
                    arg(&args, "workerId")?,
                )
                .await?,
            ),
            "cloud_sync_worker_history" => value(
                cloud_sync_worker_history(
                    host.require::<CloudSyncManager>()?,
                    arg(&args, "workerId")?,
                    arg(&args, "sessionId")?,
                    arg(&args, "from")?,
                    arg(&args, "limit")?,
                    arg(&args, "before")?,
                )
                .await?,
            ),
            "cloud_sync_worker_command" => value(
                cloud_sync_worker_command(
                    host.require::<CloudSyncManager>()?,
                    arg(&args, "workerId")?,
                    arg(&args, "sessionId")?,
                    arg(&args, "op")?,
                    arg(&args, "body")?,
                )
                .await?,
            ),
            "cloud_sync_worker_backends" => value(
                cloud_sync_worker_backends(
                    host.require::<CloudSyncManager>()?,
                    arg(&args, "workerId")?,
                )
                .await?,
            ),
            "cloud_sync_worker_models" => value(
                cloud_sync_worker_models(
                    host.require::<CloudSyncManager>()?,
                    arg(&args, "workerId")?,
                    arg(&args, "backendKey")?,
                )
                .await?,
            ),
            "cloud_sync_worker_directories" => value(
                cloud_sync_worker_directories(
                    host.require::<CloudSyncManager>()?,
                    arg(&args, "workerId")?,
                    arg(&args, "path")?,
                    arg(&args, "showHidden")?,
                )
                .await?,
            ),
            "cloud_sync_worker_attachments" => value(
                cloud_sync_worker_attachments(
                    host.require::<CloudSyncManager>()?,
                    arg(&args, "workerId")?,
                    arg(&args, "paths")?,
                )
                .await?,
            ),
            "cloud_sync_worker_create_session" => value(
                cloud_sync_worker_create_session(
                    host.require::<CloudSyncManager>()?,
                    arg(&args, "workerId")?,
                    arg(&args, "body")?,
                )
                .await?,
            ),
            "cloud_sync_create_pairing" => value(
                cloud_sync_create_pairing(
                    host.require::<CloudSyncManager>()?,
                    arg(&args, "serverUrl")?,
                )
                .await?,
            ),
            "cloud_sync_activate_backend" => value(
                cloud_sync_activate_backend(
                    host.require::<CloudSyncManager>()?,
                    arg(&args, "backendId")?,
                )
                .await?,
            ),
            "cloud_account_send_code" => value(
                cloud_account_send_code(
                    host.require::<CloudSyncManager>()?,
                    arg(&args, "serverUrl")?,
                    arg(&args, "email")?,
                )
                .await?,
            ),
            "cloud_account_sign_in" => value(
                cloud_account_sign_in(host.require::<CloudSyncManager>()?, arg(&args, "code")?)
                    .await?,
            ),
            "cloud_account_sign_out" => value(
                cloud_account_sign_out(
                    host.require::<CloudSyncManager>()?,
                    arg(&args, "backendId")?,
                )
                .await?,
            ),
            "cloud_account_methods" => value(
                cloud_account_methods(
                    host.require::<CloudSyncManager>()?,
                    arg(&args, "serverUrl")?,
                )
                .await?,
            ),
            "cloud_account_linked" => {
                value(cloud_account_linked(host.require::<CloudSyncManager>()?).await?)
            }
            "cloud_palmx_start" => value(
                cloud_palmx_start(
                    host.require::<CloudSyncManager>()?,
                    arg(&args, "serverUrl")?,
                    arg(&args, "purpose")?,
                )
                .await?,
            ),
            "cloud_palmx_poll" => {
                value(cloud_palmx_poll(host.require::<CloudSyncManager>()?).await?)
            }
            "cloud_palmx_cancel" => {
                value(cloud_palmx_cancel(host.require::<CloudSyncManager>()?).await?)
            }
            "account_default_relay" => value(account_default_relay()),
            "cloud_account_profile" => {
                value(cloud_account_profile(host.require::<CloudSyncManager>()?).await?)
            }
            "cloud_account_set_name" => value(
                cloud_account_set_name(host.require::<CloudSyncManager>()?, arg(&args, "name")?)
                    .await?,
            ),
            "cloud_palm_sign_in" => value(
                cloud_palm_sign_in(
                    host.require::<CloudSyncManager>()?,
                    arg(&args, "serverUrl")?,
                    arg(&args, "sessionId")?,
                )
                .await?,
            ),
            "cloud_palm_start" => value(
                cloud_palm_start(
                    host.require::<CloudSyncManager>()?,
                    arg(&args, "serverUrl")?,
                )
                .await?,
            ),
            "cloud_palm_poll" => value(cloud_palm_poll(host.require::<CloudSyncManager>()?).await?),
            "cloud_palm_cancel" => {
                value(cloud_palm_cancel(host.require::<CloudSyncManager>()?).await?)
            }
            "cloud_palmx_unbind" => {
                value(cloud_palmx_unbind(host.require::<CloudSyncManager>()?).await?)
            }
            "cloud_account_devices" => value(
                cloud_account_devices(host.require::<CloudSyncManager>()?, arg(&args, "request")?)
                    .await?,
            ),
            _ => unreachable!(),
        }
    }
}

mod attachments_rpc {
    use super::*;
    #[allow(unused_imports)]
    use crate::{
        attachments::*, cloud_sync::CloudSyncManager, memory::MemoryHandle,
        shell_pty::ShellPtyManager, state::AppState,
    };
    #[allow(unused_imports)]
    use kode_core::{EndpointId, SessionId};
    #[allow(unused_imports)]
    use std::sync::Arc;
    #[allow(unused_variables)]
    pub async fn invoke(
        host: &AppHandle,
        connection: &Connection,
        command: &str,
        args: Value,
    ) -> Result<Value, String> {
        match command {
            "upload_remote_attachments" => value(
                upload_remote_attachments(arg(&args, "endpointId")?, arg(&args, "paths")?).await?,
            ),
            "paste_remote_clipboard" => value(
                paste_remote_clipboard(
                    arg(&args, "endpointId")?,
                    connection.unit_channel(arg(&args, "onUploadStarted")?),
                )
                .await?,
            ),
            _ => unreachable!(),
        }
    }
}

mod extensions_rpc {
    use super::*;
    #[allow(unused_imports)]
    use crate::{
        cloud_sync::CloudSyncManager, extensions::*, memory::MemoryHandle,
        shell_pty::ShellPtyManager, state::AppState,
    };
    #[allow(unused_imports)]
    use kode_core::{EndpointId, SessionId};
    #[allow(unused_imports)]
    use std::sync::Arc;
    #[allow(unused_variables)]
    pub async fn invoke(
        host: &AppHandle,
        connection: &Connection,
        command: &str,
        args: Value,
    ) -> Result<Value, String> {
        match command {
            "extension_list" => value(extension_list(host.clone()).await?),
            "extension_install" => value(
                extension_install(host.clone(), arg(&args, "path")?, arg(&args, "link")?).await?,
            ),
            "extension_uninstall" => {
                value(extension_uninstall(host.clone(), arg(&args, "id")?).await?)
            }
            "extension_set_enabled" => value(
                extension_set_enabled(host.clone(), arg(&args, "id")?, arg(&args, "enabled")?)
                    .await?,
            ),
            "extension_start" => value(
                extension_start(host.clone(), arg(&args, "id")?, arg(&args, "locale")?).await?,
            ),
            "extension_restart" => value(extension_restart(host.clone(), arg(&args, "id")?).await?),
            "extension_logs" => value(extension_logs(host.clone(), arg(&args, "id")?)?),
            _ => unreachable!(),
        }
    }
}
