//! OpenSSH forwards owned by the bridge and shared across session requests.
use crate::messaging::{SshConfig, SshTunnel};
use std::{collections::HashMap, path::PathBuf};
use tokio::sync::Mutex;

#[derive(PartialEq, Eq, Hash, Clone, Debug)]
pub struct SshTunnelKey {
    pub host: String,
    pub port: u16,
    pub remote_port: u16,
    pub config_file: Option<PathBuf>,
    pub use_config_port: bool,
}

#[derive(Default)]
pub struct SshTunnelPool {
    state: Mutex<PoolState>,
}

#[derive(Default)]
struct PoolState {
    tunnels: HashMap<SshTunnelKey, SshTunnel>,
    closed: bool,
}

impl SshTunnelPool {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn acquire(
        &self,
        config: &SshConfig,
        use_config_port: bool,
    ) -> anyhow::Result<String> {
        config.validate()?;
        let key = SshTunnelKey {
            host: config.host.clone(),
            port: config.port,
            remote_port: config.remote_port,
            config_file: config.config_file.clone(),
            use_config_port,
        };
        let mut state = self.state.lock().await;
        if state.closed {
            anyhow::bail!("SSH tunnel pool is closed");
        }
        let tunnels = &mut state.tunnels;
        if let Some(tunnel) = tunnels.get_mut(&key) {
            if tunnel.is_alive() {
                return Ok(tunnel.url.clone());
            }
        }
        tunnels.remove(&key);
        let tunnel = if use_config_port {
            SshTunnel::start_with_config_port(config).await?
        } else {
            SshTunnel::start(config).await?
        };
        let url = tunnel.url.clone();
        tunnels.insert(key, tunnel);
        Ok(url)
    }

    pub async fn close(&self, key: &SshTunnelKey) {
        if let Some(mut tunnel) = self.state.lock().await.tunnels.remove(key) {
            tunnel.close().await;
        }
    }

    pub async fn close_all(&self) {
        let mut state = self.state.lock().await;
        state.closed = true;
        let tunnels = std::mem::take(&mut state.tunnels);
        futures_util::future::join_all(tunnels.into_values().map(|mut tunnel| async move {
            tunnel.close().await;
        }))
        .await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn key_distinguishes_port_policy() {
        let key = SshTunnelKey {
            host: "dev.example".into(),
            port: 22,
            remote_port: 47870,
            config_file: None,
            use_config_port: true,
        };
        assert_eq!(key.clone(), key);
        assert_ne!(
            SshTunnelKey {
                use_config_port: false,
                ..key.clone()
            },
            key
        );
    }

    #[tokio::test]
    async fn rejects_invalid_config() {
        let config = SshConfig {
            host: String::new(),
            port: 22,
            remote_port: 47870,
            config_file: None,
        };
        assert!(SshTunnelPool::new().acquire(&config, true).await.is_err());
    }

    #[tokio::test]
    async fn empty_close_all() {
        SshTunnelPool::new().close_all().await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn hub_shutdown_closes_the_ssh_pool() {
        use crate::messaging::{ssh_tests, Config, Hub};

        let root = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        let hub = Hub::open(
            Config {
                node_id: "ssh-shutdown-test".into(),
                database: root.path().join("backend.sqlite"),
                peers: vec![],
            },
            &ctx,
        )
        .unwrap();
        let (tunnel, pids) = ssh_tests::fixture(&root.path().join("pids")).await;
        let key = SshTunnelKey {
            host: "dev.example".into(),
            port: 22,
            remote_port: 47870,
            config_file: None,
            use_config_port: true,
        };
        let config = SshConfig {
            host: key.host.clone(),
            port: key.port,
            remote_port: key.remote_port,
            config_file: None,
        };
        ctx.ssh_pool.state.lock().await.tunnels.insert(key, tunnel);
        hub.shutdown().unwrap().await.unwrap();
        assert!(ctx.ssh_pool.state.lock().await.tunnels.is_empty());
        assert_eq!(
            ctx.ssh_pool
                .acquire(&config, true)
                .await
                .unwrap_err()
                .to_string(),
            "SSH tunnel pool is closed"
        );
        ssh_tests::assert_stopped(pids).await;
    }
}
