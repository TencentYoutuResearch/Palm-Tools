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
    tunnels: Mutex<HashMap<SshTunnelKey, SshTunnel>>,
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
        let mut tunnels = self.tunnels.lock().await;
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
        if let Some(mut tunnel) = self.tunnels.lock().await.remove(key) {
            tunnel.close().await;
        }
    }

    pub async fn close_all(&self) {
        let tunnels = std::mem::take(&mut *self.tunnels.lock().await);
        for mut tunnel in tunnels.into_values() {
            tunnel.close().await;
        }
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
}
