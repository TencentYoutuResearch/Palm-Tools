//! Frontend-independent Kode service, launchable by the desktop binary,
//! `kode-session-server`, and `kode --kode-workbench-server`.
use anyhow::{bail, Context, Result};

pub async fn run(args: impl Iterator<Item = String>) -> Result<()> {
    std::env::remove_var("KODE_GUI_RUNTIME");
    let mut args = args;
    let mut config = None;
    let mut token_file = None;
    let mut accept_legacy_bridge_token = false;
    let mut bind = "127.0.0.1:47870".to_owned();
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--bootstrap-workbench" => return super::bootstrap::run(args).await,
            "--config" => config = args.next(),
            "--token-file" => token_file = args.next(),
            "--accept-legacy-bridge-token" => accept_legacy_bridge_token = true,
            "--bind" => bind = args.next().context("--bind requires an address")?,
            "--help" => {
                println!(
                    "kode-session-server --config CONFIG.json --token-file TOKEN [--bind 127.0.0.1:47870]"
                );
                return Ok(());
            }
            _ => bail!("unknown service argument: {arg}"),
        }
    }
    let config: super::Config =
        serde_json::from_slice(&std::fs::read(config.context("--config is required")?)?)?;
    let token = std::fs::read_to_string(token_file.context("--token-file is required")?)?
        .trim()
        .to_owned();
    if token.len() < 32 {
        bail!("administrator token must contain at least 32 bytes")
    }
    let state_path = crate::host_discovery::gui_state_path();
    let selected = state_path
        .and_then(|path| std::fs::read(path).ok())
        .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
        .and_then(|state| state["config_path"].as_str().map(std::path::PathBuf::from));
    let legacy = selected
        .as_deref()
        .map(kode_core::config::Config::load_from)
        .unwrap_or_else(kode_core::config::Config::load);
    // Shared workbenches also own remote terminals. Existing CLI hooks can
    // publish their native thread IDs to this instance without changing CLI settings.
    let relay = match crate::HookRelay::new().await {
        Ok(relay) => Some(relay),
        Err(error) => {
            tracing::warn!(%error, "native terminal hooks are unavailable");
            None
        }
    };
    let ctx = crate::build_runtime_ctx_with_hooks(legacy, token, relay);
    if accept_legacy_bridge_token {
        // The adopted headless process served both its workbench token and
        // this endpoint token. Existing GUI endpoints may still use the latter.
        if let Some(token) = crate::saved_bridge_token(&crate::state_path()?) {
            ctx.runtimes.add_admin_token(token);
        }
    }
    let hub = super::Hub::open(config, &ctx)?;
    let listener = tokio::net::TcpListener::bind(&bind).await?;
    let actual = listener.local_addr()?;
    *ctx.listen_addr.lock() = Some(actual);
    let pairings = crate::direct_pairing::DirectPairings::default();
    let router = crate::build_router_with_pairings(ctx.clone(), pairings, hub.router());
    hub.start();
    super::pa_git_sync::start(&hub);
    spawn_memory_git_sync();
    let cloud = crate::cloud_sync::CloudSyncManager::new(ctx.clone());
    cloud.start_saved();
    println!("kode-session-server {} {}", hub.node_id(), actual);
    let shutdown_hub = hub.clone();
    let result = axum::serve(listener, crate::bridge_service(router))
        .with_graceful_shutdown(async move {
            crate::shutdown_signal().await;
            if let Some(cleanup) = shutdown_hub.shutdown() {
                let _ = cleanup.await;
            }
        })
        .await;
    if let Some(cleanup) = hub.shutdown() {
        let _ = cleanup.await;
    }
    result?;
    Ok(())
}

/// Keep configured vaults in sync when this service runs without the desktop UI.
fn spawn_memory_git_sync() {
    use kode_memory::git_sync;
    use std::time::Duration;

    let root = crate::resolve_memory_root();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(2)).await;
        loop {
            let root = root.clone();
            let result = tokio::task::spawn_blocking(move || {
                if !git_sync::is_enabled(&root) {
                    return Ok(());
                }
                git_sync::sync_background(
                    &root,
                    &git_sync::SyncOpts {
                        do_pull: true,
                        do_push: true,
                        message: Some("kode-memory: periodic sync".into()),
                    },
                    false,
                    None,
                )
                .map(|_| ())
            })
            .await;
            match result {
                Ok(Ok(())) => {}
                Ok(Err(error)) => tracing::warn!(%error, "memory.git_sync periodic failed"),
                Err(error) => tracing::warn!(%error, "memory.git_sync worker failed"),
            }
            tokio::time::sleep(Duration::from_secs(300)).await;
        }
    });
}
