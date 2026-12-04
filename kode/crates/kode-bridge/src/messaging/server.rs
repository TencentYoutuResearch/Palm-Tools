//! Frontend-independent Kode service, launchable by the desktop binary,
//! `kode-session-server`, and `kode --kode-workbench-server`.
use anyhow::{bail, Context, Result};

pub async fn run(args: impl Iterator<Item = String>) -> Result<()> {
    std::env::remove_var("KODE_GUI_RUNTIME");
    let mut args = args;
    let mut config = None;
    let mut token_file = None;
    let mut bind = "127.0.0.1:47870".to_owned();
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--bootstrap-workbench" => return super::bootstrap::run(args).await,
            "--config" => config = args.next(),
            "--token-file" => token_file = args.next(),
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
    let ctx = crate::build_runtime_ctx(legacy, token);
    let hub = super::Hub::open(config, &ctx)?;
    let listener = tokio::net::TcpListener::bind(&bind).await?;
    let actual = listener.local_addr()?;
    *ctx.listen_addr.lock() = Some(actual);
    let pairings = crate::direct_pairing::DirectPairings::default();
    let router = crate::build_router_with_pairings(ctx.clone(), pairings, hub.router());
    hub.start();
    let cloud = crate::cloud_sync::CloudSyncManager::new(ctx.clone());
    cloud.start_saved();
    println!("kode-session-server {} {}", hub.node_id(), actual);
    let shutdown_hub = hub.clone();
    axum::serve(listener, crate::bridge_service(router))
        .with_graceful_shutdown(async move {
            let _ = tokio::signal::ctrl_c().await;
            shutdown_hub.shutdown();
        })
        .await?;
    hub.shutdown();
    Ok(())
}
