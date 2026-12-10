//! Deployment jobs: one ordered, cancellable, idempotent pipeline shared by
//! GUI and DSH. Everything SSH-shaped goes through `remote_hosts::ssh`.
use crate::remote_hosts::ssh::{self, CancelToken, SshTarget};
use anyhow::{bail, Result};
use serde::{Deserialize, Serialize};
use std::{future::Future, path::PathBuf};

pub const STEPS: &[&str] = &[
    "probe",
    "package",
    "upload",
    "bootstrap",
    "register_peer",
    "save_host",
];

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct DeployRequest {
    #[serde(default)]
    pub display_name: String,
    pub ssh: SshTarget,
    /// Existing node_id: repeating a deployment becomes an upgrade.
    #[serde(default)]
    pub node_id: Option<String>,
    /// Restricts package selection in tests/CI; otherwise auto-detected.
    #[serde(default)]
    pub package_override: Option<PathBuf>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Platform {
    pub os: String,
    pub arch: String,
}

impl Platform {
    pub fn target_triple(&self) -> String {
        let arch = match self.arch.as_str() {
            "x86_64" | "amd64" => "x86_64",
            "aarch64" | "arm64" => "aarch64",
            other => other,
        };
        match self.os.as_str() {
            "Linux" => format!("{arch}-unknown-linux-musl"),
            "Darwin" => format!("{arch}-apple-darwin"),
            other => format!("{arch}-{other}"),
        }
        .to_string()
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Package {
    pub local_path: PathBuf,
    pub target: String,
}

/// A bootstrap prints only the peer identity, port and link token; the remote
/// administrator token never travels back to the deploying frontend.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BootstrapResult {
    pub node_id: String,
    pub remote_port: u16,
    pub link_token: String,
}

/// Injected in unit tests; the production implementation is `SshExecutor`.
pub trait DeployExecutor: Send + Sync + 'static {
    fn probe(
        &self,
        target: &SshTarget,
        cancel: &CancelToken,
    ) -> impl Future<Output = Result<Platform>> + Send;
    fn package(&self, platform: &Platform, requested: Option<&PathBuf>) -> Result<Package>;
    fn upload(
        &self,
        target: &SshTarget,
        package: &Package,
        cancel: &CancelToken,
    ) -> impl Future<Output = Result<String>> + Send;
    fn bootstrap(
        &self,
        target: &SshTarget,
        staging: &str,
        upgrade: bool,
        local_node: &str,
        cancel: &CancelToken,
    ) -> impl Future<Output = Result<BootstrapResult>> + Send;
    fn register_peer(
        &self,
        result: &BootstrapResult,
        target: &SshTarget,
    ) -> Result<()>;
}

/// The real executor: no legacy `kode headless`/9870 service, no remote admin
/// token on this side of the connection.
pub struct SshExecutor {
    local_node: String,
    hub: Option<std::sync::Arc<crate::messaging::Hub>>,
}

impl SshExecutor {
    pub fn new(local_node: String, hub: Option<std::sync::Arc<crate::messaging::Hub>>) -> Self {
        Self { local_node, hub }
    }
}

fn parse_platform(stdout: &str) -> Result<Platform> {
    let mut lines = stdout.lines().map(str::trim).filter(|l| !l.is_empty());
    let os = lines.next().unwrap_or_default().to_string();
    let arch = lines.next().unwrap_or_default().to_string();
    if !matches!(os.as_str(), "Linux" | "Darwin")
        || !matches!(arch.as_str(), "x86_64" | "aarch64" | "arm64" | "amd64")
    {
        bail!("unsupported remote platform")
    }
    Ok(Platform { os, arch })
}

fn bundle_candidates(target: &str) -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Some(raw) = std::env::var_os("KODE_REMOTE_BRIDGE_BUNDLE") {
        out.push(PathBuf::from(raw));
    }
    let name = if target.starts_with("x86_64-unknown-linux") {
        "kode-remote-memory-bridge-linux-musl.tar.gz"
    } else {
        "kode-remote-bridge-bundle.tar.gz"
    };
    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..");
    out.push(manifest.join("apps/gui/src-tauri/resources").join(name));
    out.push(PathBuf::from("/Applications/kode.app/Contents/Resources/resources").join(name));
    out
}

impl DeployExecutor for SshExecutor {
    async fn probe(&self, target: &SshTarget, cancel: &CancelToken) -> Result<Platform> {
        let args = ssh::SshArgs::new(target)?;
        let output = ssh::exec(&args, "uname -s; uname -m", None, None, cancel)
            .await?
            .require_success()?;
        parse_platform(&String::from_utf8_lossy(&output))
    }

    fn package(&self, platform: &Platform, requested: Option<&PathBuf>) -> Result<Package> {
        let target = platform.target_triple();
        let found = requested
            .cloned()
            .map(Ok)
            .unwrap_or_else(|| {
                bundle_candidates(&target)
                    .into_iter()
                    .find(|p| p.is_file())
                    .ok_or_else(|| anyhow::anyhow!("no kode bundle for {target}"))
            })?;
        if !found.is_file() {
            bail!("kode bundle is missing: {}", found.display());
        }
        Ok(Package {
            local_path: found,
            target,
        })
    }

    async fn upload(
        &self,
        target: &SshTarget,
        package: &Package,
        cancel: &CancelToken,
    ) -> Result<String> {
        let args = ssh::SshArgs::new(target)?;
        let staging = format!("/tmp/kode-workbench-{}.tar.gz", uuid::Uuid::new_v4());
        ssh::upload_file(&args, &package.local_path, &staging, false, None, cancel)
            .await?
            .require_success()?;
        Ok(staging)
    }

    async fn bootstrap(
        &self,
        target: &SshTarget,
        staging: &str,
        upgrade: bool,
        local_node: &str,
        cancel: &CancelToken,
    ) -> Result<BootstrapResult> {
        let args = ssh::SshArgs::new(target)?;
        let dir = format!("/tmp/kode-workbench-{}", uuid::Uuid::new_v4());
        let token = uuid::Uuid::new_v4().simple().to_string() + &uuid::Uuid::new_v4().simple().to_string();
        let local_node = if local_node.is_empty() { &self.local_node } else { local_node };
        let command = bootstrap_command(&dir, staging, local_node, &token, upgrade);
        let output = ssh::exec(&args, &command, None, None, cancel)
            .await?
            .require_success()?;
        let text = String::from_utf8_lossy(&output);
        let line = text.lines().filter(|l| l.trim_start().starts_with('{')).last()
            .ok_or_else(|| anyhow::anyhow!("bootstrap returned no connection metadata"))?;
        let value: serde_json::Value = serde_json::from_str(line.trim())?;
        Ok(BootstrapResult {
            node_id: value["node_id"].as_str().unwrap_or_default().to_string(),
            remote_port: value["remote_port"].as_u64().unwrap_or(0) as u16,
            link_token: value["link_token"].as_str().unwrap_or_default().to_string(),
        })
    }

    fn register_peer(&self, result: &BootstrapResult, target: &SshTarget) -> Result<()> {
        let hub = self
            .hub
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("local workbench hub unavailable"))?;
        if result.node_id.is_empty() || result.link_token.len() < 32 || result.remote_port == 0 {
            bail!("invalid bootstrap metadata")
        }
        hub.register_peer(crate::messaging::Peer {
            node_id: result.node_id.clone(),
            link_token: result.link_token.clone(),
            url: None,
            ssh: Some(crate::messaging::SshConfig {
                host: target.host.clone(),
                port: target.port,
                remote_port: result.remote_port,
                config_file: target.config_file.clone(),
            }),
        })
    }
}

/// Non-interactive `ssh host cmd` gets sshd's bare PATH, and the service
/// started below inherits it, so agent CLIs in `~/.local/bin` and the like
/// would be missing. Adopt the login shell's PATH first; banners printed by
/// profiles are filtered out by the marker.
const LOGIN_PATH: &str = r#"p=$("${SHELL:-/bin/sh}" -lc 'printf "__KODE_PATH__%s\n" "$PATH"' </dev/null 2>/dev/null | sed -n 's/^__KODE_PATH__//p' | tail -n 1); [ -n "$p" ] && PATH="$p" && export PATH; "#;

/// Remote bootstrap command: install/upgrade the shared service, then refresh
/// the agents' memory MCP registration (the legacy 9870 unit did both).
fn bootstrap_command(dir: &str, staging: &str, local_node: &str, token: &str, upgrade: bool) -> String {
    let quoted = |s: &str| ssh::shell_quote(s);
    format!(
        "{LOGIN_PATH}mkdir -p {} && tar -xzf {} -C {} ./bin/kode && chmod 700 {}/bin/kode && {}/bin/kode --kode-workbench-server --bootstrap-workbench --local-node {} --link-token {} --agent-authority {} && {}/bin/kode --kode-setup-memory-mcp; rc=$?; rm -rf {} {}; exit $rc",
        quoted(dir),
        quoted(staging),
        quoted(dir),
        dir,
        dir,
        quoted(local_node),
        quoted(token),
        if upgrade { "--upgrade" } else { "" },
        dir,
        quoted(dir),
        quoted(staging),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn platform_maps_to_bundle_target() {
        assert_eq!(
            Platform { os: "Linux".into(), arch: "x86_64".into() }.target_triple(),
            "x86_64-unknown-linux-musl"
        );
        assert_eq!(
            Platform { os: "Darwin".into(), arch: "arm64".into() }.target_triple(),
            "aarch64-apple-darwin"
        );
    }

    #[test]
    fn bootstrap_command_installs_memory_mcp_and_upgrades_idempotently() {
        let command = bootstrap_command("/tmp/stage", "/tmp/bundle.tar.gz", "local-node", "secret-token", true);
        assert!(command.contains("--bootstrap-workbench"));
        assert!(command.contains("--upgrade"));
        assert!(command.contains("--agent-authority"));
        assert!(command.contains("--kode-setup-memory-mcp"));
        assert!(command.contains("rm -rf"));
        assert!(command.starts_with(LOGIN_PATH));
        assert!(!bootstrap_command("/tmp/stage", "/tmp/bundle.tar.gz", "local-node", "secret-token", false).contains("--upgrade"));
    }

    #[test]
    fn probe_output_parses_cleanly() {
        let p = parse_platform("Linux\nx86_64\n").unwrap();
        assert_eq!(p.os, "Linux");
        assert!(parse_platform("Windows\nx86_64\n").is_err());
    }
}
