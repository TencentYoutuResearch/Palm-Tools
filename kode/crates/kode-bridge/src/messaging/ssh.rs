//! OpenSSH transport only. This module never replays a runtime action.
use anyhow::{bail, Result};
use crate::remote_hosts::ssh::{SshArgs, SshTarget};
use kode_core::process::HideConsole;
use serde::{Deserialize, Serialize};
use std::io::{BufRead, Write};
use tokio::process::{Child, Command};
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SshConfig {
    pub host: String,
    #[serde(default = "port")]
    pub port: u16,
    pub remote_port: u16,
    pub config_file: Option<std::path::PathBuf>,
}
fn port() -> u16 {
    22
}
impl SshConfig {
    fn target(&self, use_config_port: bool) -> SshTarget {
        SshTarget {
            host: self.host.clone(),
            port: self.port,
            config_file: self.config_file.clone(),
            use_config_port,
        }
    }

    pub fn validate(&self) -> Result<()> {
        self.target(false).validate()?;
        if self.remote_port == 0 {
            bail!("invalid SSH configuration")
        }
        Ok(())
    }
}
pub struct Tunnel {
    child: Child,
    pub url: String,
}
impl Tunnel {
    pub fn is_alive(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }

    pub async fn start(config: &SshConfig) -> Result<Self> {
        Self::start_inner(config, false).await
    }

    /// Match the desktop bridge, which leaves the default port to OpenSSH.
    pub async fn start_with_config_port(config: &SshConfig) -> Result<Self> {
        Self::start_inner(config, true).await
    }

    async fn start_inner(config: &SshConfig, use_config_port: bool) -> Result<Self> {
        config.validate()?;
        let listener = std::net::TcpListener::bind("127.0.0.1:0")?;
        let local_port = listener.local_addr()?.port();
        drop(listener);
        let args = SshArgs::new(&config.target(use_config_port))?;
        let mut child = Command::new("ssh")
            .hide_console()
            .args(args.tunnel_args(local_port, config.remote_port))
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .kill_on_drop(true)
            .spawn()?;
        for _ in 0..100 {
            if child.try_wait()?.is_some() {
                bail!("SSH tunnel exited before becoming ready")
            }
            if tokio::net::TcpStream::connect(("127.0.0.1", local_port))
                .await
                .is_ok()
            {
                return Ok(Self {
                    child,
                    url: format!("http://127.0.0.1:{local_port}"),
                });
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
        let _ = child.kill().await;
        bail!("SSH tunnel startup timed out")
    }
    pub async fn close(&mut self) {
        let _ = self.child.kill().await;
        let _ = self.child.wait().await;
    }
}

/// Serve an owned OpenSSH tunnel until stdin closes.
pub async fn run_stdio_tunnel(mut args: impl Iterator<Item = String>) -> Result<()> {
    let (tx, mut rx) = tokio::sync::mpsc::channel(1);
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines() {
            if tx.blocking_send(line).is_err() {
                break;
            }
        }
    });
    let Some(line) = rx.recv().await else {
        bail!("missing tunnel configuration")
    };
    let config: SshConfig = serde_json::from_str(&line?)?;
    let mut tunnel = if args.any(|arg| arg == "--use-config-port") {
        Tunnel::start_with_config_port(&config).await?
    } else {
        Tunnel::start(&config).await?
    };
    println!("{}", serde_json::json!({ "url": tunnel.url }));
    std::io::stdout().flush()?;
    // A parent crash closes stdin. No detached forwarding process survives it.
    tokio::select! { _ = rx.recv() => {}, _ = tokio::signal::ctrl_c() => {} }
    tunnel.close().await;
    Ok(())
}
