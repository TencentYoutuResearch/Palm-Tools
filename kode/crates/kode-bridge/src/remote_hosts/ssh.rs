//! The one place where OpenSSH argv, remote execution and uploads are defined.
//!
//! Every SSH consumer (tunnels, deployment jobs, DSH's extra install step) builds
//! its argv through [`SshArgs`]. Credentials and policy live here so a frontend
//! can never invent a different `BatchMode` / host-key / keepalive policy.
use anyhow::{bail, Context as _, Result};
use kode_core::process::HideConsole;
use serde::{Deserialize, Serialize};
use std::{
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};
use tokio::{process::Command, sync::Notify};

pub const CONNECT_TIMEOUT: u16 = 8;
pub const SERVER_ALIVE_INTERVAL: u16 = 15;
pub const SERVER_ALIVE_COUNT_MAX: u16 = 3;
pub const DEFAULT_PORT: u16 = 22;
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(600);
const MAX_OUTPUT_BYTES: usize = 4 * 1024 * 1024;

fn default_port() -> u16 {
    DEFAULT_PORT
}

/// SSH coordinates of a unified host record. `use_config_port` lets OpenSSH
/// resolve the port from `-F <config_file>` when the recorded port is 22.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SshTarget {
    pub host: String,
    #[serde(default = "default_port")]
    pub port: u16,
    #[serde(default)]
    pub config_file: Option<PathBuf>,
    #[serde(default)]
    pub use_config_port: bool,
}

impl SshTarget {
    pub fn new(host: impl Into<String>) -> Self {
        Self {
            host: host.into(),
            port: DEFAULT_PORT,
            config_file: None,
            use_config_port: false,
        }
    }

    pub fn validate(&self) -> Result<()> {
        if self.host.is_empty()
            || self.host.starts_with('-')
            || self.host.len() > 255
            || self
                .host
                .bytes()
                .any(|b| b.is_ascii_whitespace() || b.is_ascii_control())
            || self.port == 0
        {
            bail!("invalid SSH host configuration")
        }
        if let Some(path) = &self.config_file {
            if path.as_os_str().is_empty()
                || path
                    .to_string_lossy()
                    .bytes()
                    .any(|b| b.is_ascii_control())
            {
                bail!("invalid SSH config file")
            }
        }
        Ok(())
    }
}

/// Validated argv builder shared by tunnels, remote exec and uploads.
#[derive(Clone, Debug)]
pub struct SshArgs {
    target: SshTarget,
}

impl SshArgs {
    pub fn new(target: &SshTarget) -> Result<Self> {
        target.validate()?;
        Ok(Self {
            target: target.clone(),
        })
    }

    pub fn target(&self) -> &SshTarget {
        &self.target
    }

    /// Canonical options before the destination. `scp_args` only rewrites the
    /// port flag spelling (-p -> -P); everything else is byte-identical.
    pub fn policy(&self) -> Vec<String> {
        let mut args = Vec::new();
        if let Some(path) = &self.target.config_file {
            args.push("-F".into());
            args.push(path.to_string_lossy().into_owned());
        }
        for option in [
            "BatchMode=yes".to_string(),
            "StrictHostKeyChecking=accept-new".to_string(),
            format!("ConnectTimeout={CONNECT_TIMEOUT}"),
            format!("ServerAliveInterval={SERVER_ALIVE_INTERVAL}"),
            format!("ServerAliveCountMax={SERVER_ALIVE_COUNT_MAX}"),
        ] {
            args.push("-o".into());
            args.push(option);
        }
        if !self.target.use_config_port || self.target.port != DEFAULT_PORT {
            args.push("-p".into());
            args.push(self.target.port.to_string());
        }
        args
    }

    /// `ssh [options] [-T] <host> [remote command]` without the program name.
    pub fn ssh_args(&self, extra: &[&str], remote_command: Option<&str>) -> Vec<String> {
        let mut args = self.policy();
        args.extend(extra.iter().map(|s| (*s).to_string()));
        args.push(self.target.host.clone());
        if let Some(command) = remote_command {
            args.push(command.to_string());
        }
        args
    }

    pub fn tunnel_args(&self, local_port: u16, remote_port: u16) -> Vec<String> {
        let forward = format!("127.0.0.1:{local_port}:127.0.0.1:{remote_port}");
        self.ssh_args(
            &[
                "-N",
                "-T",
                "-o",
                "ExitOnForwardFailure=yes",
                // The tunnel lifetime must belong to the process we spawn.
                "-o",
                "ControlPath=none",
                "-o",
                "IgnoreUnknown=ForkAfterAuthentication",
                "-o",
                "ForkAfterAuthentication=no",
                "-L",
                &forward,
            ],
            None,
        )
    }

    /// `scp [options] <local> <host>:<remote>` without the program name.
    pub fn scp_args(&self, local: &Path, remote: &str) -> Vec<String> {
        self.scp_args_with(&[], local, remote)
    }

    pub fn scp_args_with(&self, extra: &[&str], local: &Path, remote: &str) -> Vec<String> {
        let mut args = self
            .policy()
            .into_iter()
            .map(|a| if a == "-p" { "-P".into() } else { a })
            .collect::<Vec<_>>();
        args.extend(extra.iter().map(|a| (*a).to_string()));
        args.push(local.to_string_lossy().into_owned());
        args.push(format!("{}:{}", self.target.host, remote));
        args
    }

    pub fn ssh_command(&self, extra: &[&str], remote_command: Option<&str>) -> Command {
        let mut command = Command::new("ssh").hide_console();
        command.args(self.ssh_args(extra, remote_command));
        command
    }

    pub fn scp_command(&self, local: &Path, remote: &str) -> Command {
        self.scp_command_with(&[], local, remote)
    }

    pub fn scp_command_with(&self, extra: &[&str], local: &Path, remote: &str) -> Command {
        let mut command = Command::new("scp").hide_console();
        command.args(self.scp_args_with(extra, local, remote));
        command
    }
}

/// Cooperative cancellation usable by deployment jobs and single primitives.
#[derive(Clone, Debug)]
pub struct CancelToken {
    flag: Arc<AtomicBool>,
    notify: Arc<Notify>,
}

impl Default for CancelToken {
    fn default() -> Self {
        Self::new()
    }
}

impl CancelToken {
    pub fn new() -> Self {
        Self {
            flag: Arc::new(AtomicBool::new(false)),
            notify: Arc::new(Notify::new()),
        }
    }

    pub fn cancel(&self) {
        self.flag.store(true, Ordering::SeqCst);
        self.notify.notify_waiters();
    }

    pub fn is_cancelled(&self) -> bool {
        self.flag.load(Ordering::SeqCst)
    }

    async fn cancelled(&self) {
        loop {
            let notified = self.notify.notified();
            if self.is_cancelled() {
                return;
            }
            notified.await;
        }
    }
}

#[derive(Debug)]
pub struct ExecOutput {
    pub code: i32,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
}

impl ExecOutput {
    pub fn require_success(self) -> Result<Vec<u8>> {
        if self.code != 0 {
            // Never echo tokens: commands/stdin may contain them, so only the
            // process' own stderr is surfaced, and only as a bounded prefix.
            bail!(
                "remote command failed (exit {}): {}",
                self.code,
                String::from_utf8_lossy(&self.stderr[..self.stderr.len().min(512)])
                    .trim()
                    .to_string()
            )
        }
        Ok(self.stdout)
    }
}

/// Run a process with optional stdin, a timeout and cancellation. Credentials
/// never appear in logs: argv and stdin are never logged by this module.
async fn run_command(
    mut command: Command,
    stdin: Option<Vec<u8>>,
    timeout: Duration,
    cancel: &CancelToken,
) -> Result<ExecOutput> {
    if cancel.is_cancelled() {
        bail!("operation cancelled")
    }
    command
        .stdin(if stdin.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child = command.spawn().context("spawn failed")?;
    let mut stdout_handle = child.stdout.take().context("stdout pipe")?;
    let mut stderr_handle = child.stderr.take().context("stderr pipe")?;
    let mut writer = child.stdin.take();
    let stdin_task = match (stdin, writer.take()) {
        (Some(data), Some(mut pipe)) => Some(tokio::spawn(async move {
            use tokio::io::AsyncWriteExt;
            pipe.write_all(&data).await.map_err(anyhow::Error::from)
        })),
        _ => None,
    };
    let stdout_task = tokio::spawn(async move {
        use tokio::io::AsyncReadExt;
        let mut buf = Vec::new();
        let mut chunk = [0u8; 8192];
        loop {
            let n = stdout_handle.read(&mut chunk).await?;
            if n == 0 || buf.len() >= MAX_OUTPUT_BYTES {
                break;
            }
            buf.extend_from_slice(&chunk[..n]);
        }
        Ok::<Vec<u8>, std::io::Error>(buf)
    });
    let stderr_task = tokio::spawn(async move {
        use tokio::io::AsyncReadExt;
        let mut buf = Vec::new();
        let mut chunk = [0u8; 8192];
        loop {
            let n = stderr_handle.read(&mut chunk).await?;
            if n == 0 || buf.len() >= MAX_OUTPUT_BYTES {
                break;
            }
            buf.extend_from_slice(&chunk[..n]);
        }
        Ok::<Vec<u8>, std::io::Error>(buf)
    });

    let outcome = tokio::select! {
        result = child.wait() => result.map(|status| status.code().unwrap_or(-1)).map_err(anyhow::Error::from),
        _ = cancel.cancelled() => Err(anyhow::anyhow!("operation cancelled")),
        _ = tokio::time::sleep(timeout) => Err(anyhow::anyhow!("operation timed out")),
    };
    if outcome.is_err() {
        let _ = child.kill().await;
    }
    let _ = child.wait().await;
    if let Some(task) = stdin_task {
        let _ = task.await;
    }
    let stdout = stdout_task.await.context("stdout task")?.unwrap_or_default();
    let stderr = stderr_task.await.context("stderr task")?.unwrap_or_default();
    Ok(ExecOutput {
        code: outcome?,
        stdout,
        stderr,
    })
}

/// Remote execution with optional stdin, used by deployment jobs and DSH's
/// extra install step through the admin API.
pub async fn exec(
    args: &SshArgs,
    command: &str,
    stdin: Option<Vec<u8>>,
    timeout: Option<Duration>,
    cancel: &CancelToken,
) -> Result<ExecOutput> {
    if command.trim().is_empty() {
        bail!("empty remote command")
    }
    run_command(
        args.ssh_command(&["-T"], Some(command)),
        stdin,
        timeout.unwrap_or(DEFAULT_TIMEOUT),
        cancel,
    )
    .await
}

/// Upload a local file. The remote path is quoted here, never by the caller.
pub async fn upload_file(
    args: &SshArgs,
    local: &Path,
    remote_path: &str,
    recursive: bool,
    timeout: Option<Duration>,
    cancel: &CancelToken,
) -> Result<ExecOutput> {
    if !recursive && !local.is_file() {
        bail!("local upload file is missing")
    }
    if recursive && !local.exists() {
        bail!("local upload path is missing")
    }
    let extra: &[&str] = if recursive { &["-O", "-r"] } else { &["-O"] };
    run_command(
        args.scp_command_with(extra, local, &scp_remote_path(remote_path)),
        None,
        timeout.unwrap_or(DEFAULT_TIMEOUT),
        cancel,
    )
    .await
}

/// Upload bytes by streaming stdin into a remote file; avoids local staging
/// for DSH's extra install step.
pub async fn upload_bytes(
    args: &SshArgs,
    data: Vec<u8>,
    remote_path: &str,
    timeout: Option<Duration>,
    cancel: &CancelToken,
) -> Result<ExecOutput> {
    exec(
        args,
        &format!("cat > {}", shell_quote(remote_path)),
        Some(data),
        timeout,
        cancel,
    )
    .await
}

/// The remote half of a legacy (`-O`) scp target. The remote shell parses it
/// exactly once, so it takes one layer of shell quoting; wrapping that in double
/// quotes as well leaves the single quotes in the file name.
pub fn scp_remote_path(path: &str) -> String {
    shell_quote(path)
}

pub fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn target() -> SshTarget {
        SshTarget {
            host: "dev.example".into(),
            port: 2202,
            config_file: Some(PathBuf::from("/tmp/kode-ssh-config")),
            use_config_port: false,
        }
    }

    #[test]
    fn scp_remote_path_is_quoted_once_for_the_remote_shell() {
        assert_eq!(scp_remote_path("/tmp/kode-1.tar.gz"), "'/tmp/kode-1.tar.gz'");
        assert_eq!(scp_remote_path("/tmp/a b"), "'/tmp/a b'");
        let args = SshArgs::new(&target()).unwrap();
        let flat = args.scp_args_with(&["-O"], Path::new("/x"), &scp_remote_path("/tmp/k.tgz"));
        assert_eq!(flat.last().unwrap(), "dev.example:'/tmp/k.tgz'");
    }

    #[test]
    fn shared_args_carry_config_file_custom_port_and_accept_new() {
        let args = SshArgs::new(&target()).unwrap();
        let flat = args.ssh_args(&["-T"], Some("uname -s"));
        assert_eq!(flat[0..2], ["-F", "/tmp/kode-ssh-config"]);
        assert!(flat.windows(2).any(|w| w == ["-o", "BatchMode=yes"]));
        assert!(flat
            .windows(2)
            .any(|w| w == ["-o", "StrictHostKeyChecking=accept-new"]));
        assert!(flat.windows(2).any(|w| w == ["-o", "ConnectTimeout=8"]));
        assert!(flat
            .windows(2)
            .any(|w| w == ["-o", "ServerAliveInterval=15"]));
        assert!(flat
            .windows(2)
            .any(|w| w == ["-o", "ServerAliveCountMax=3"]));
        assert!(flat.windows(2).any(|w| w == ["-p", "2202"]));
        assert!(flat.ends_with(&["-T".to_string(), "dev.example".into(), "uname -s".into()]));
    }

    #[test]
    fn use_config_port_leaves_default_port_to_openssh() {
        let mut target = target();
        target.port = 22;
        target.use_config_port = true;
        let args = SshArgs::new(&target).unwrap();
        let flat = args.ssh_args(&[], None);
        assert!(!flat.iter().any(|a| a == "-p"));
        assert!(flat.contains(&"-F".to_string()));
        let mut explicit = target.clone();
        explicit.port = 2222;
        let flat = SshArgs::new(&explicit).unwrap().ssh_args(&[], None);
        assert!(flat.windows(2).any(|w| w == ["-p", "2222"]));
    }

    #[test]
    fn scp_tunnel_and_exec_share_the_same_options() {
        let args = SshArgs::new(&target()).unwrap();
        let exec = args.ssh_args(&["-T"], Some("true"));
        let scp = args.scp_args(Path::new("/tmp/payload.tar.gz"), "stage/payload.tar.gz");
        let tunnel = args.tunnel_args(19000, 47870);
        let policy = args.policy();
        assert!(exec.starts_with(&policy));
        assert!(tunnel.starts_with(&policy));
        let scp_policy = policy
            .iter()
            .map(|a| if a == "-p" { "-P".into() } else { a.clone() })
            .collect::<Vec<_>>();
        assert!(scp.starts_with(&scp_policy));
        assert!(tunnel.windows(2).any(|w| w == ["-o", "ExitOnForwardFailure=yes"]));
        assert!(tunnel.windows(2).any(|w| w == ["-o", "ControlPath=none"]));
        assert!(tunnel.windows(2).any(|w| w == ["-o", "ForkAfterAuthentication=no"]));
        assert!(tunnel
            .windows(2)
            .any(|w| w == ["-L", "127.0.0.1:19000:127.0.0.1:47870"]));
        assert_eq!(scp.last().unwrap(), "dev.example:stage/payload.tar.gz");
    }

    #[test]
    fn validation_rejects_option_injection_and_bad_ports() {
        for bad in ["", "-oProxyCommand=evil", "two words", "a\nhost"] {
            let mut target = target();
            target.host = bad.into();
            assert!(target.validate().is_err(), "{bad:?} should be rejected");
        }
        let mut target = target();
        target.port = 0;
        assert!(SshArgs::new(&target).is_err());
        target.port = 22;
        target.config_file = Some(PathBuf::from(""));
        assert!(SshArgs::new(&target).is_err());
    }

    #[test]
    fn shell_quote_keeps_single_quotes_out_of_the_remote_shell() {
        assert_eq!(shell_quote("a b'c"), "'a b'\\''c'");
    }

    #[tokio::test]
    async fn cancel_token_stops_pending_operations() {
        let cancel = CancelToken::new();
        cancel.cancel();
        assert!(cancel.is_cancelled());
        let args = SshArgs::new(&target()).unwrap();
        assert!(exec(&args, "true", None, None, &cancel).await.is_err());
    }
}
