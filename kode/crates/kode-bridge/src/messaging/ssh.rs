//! OpenSSH transport only. This module never replays a runtime action.
use crate::remote_hosts::ssh::{SshArgs, SshTarget};
use anyhow::{bail, Result};
#[cfg(not(unix))]
use kode_core::process::HideConsole;
use serde::{Deserialize, Serialize};
use std::{
    io::{BufRead, Write},
    process::Stdio,
    time::Duration,
};
use tokio::process::{Child, Command};

#[cfg(unix)]
const TERMINATION_GRACE: Duration = Duration::from_millis(250);

// The shell leads the group and reaps ssh. Its watchdog holds a read end of
// the owner's stdin pipe, so even SIGKILL of the owner triggers group cleanup.
// On normal ssh exit the shell exits; the owner then closes the pipe as well.
#[cfg(unix)]
const SUPERVISE_TUNNEL: &str = r#"
trap '' TERM
exec 3<&0
(
    IFS= read -r unused <&3
    kill -TERM "-$$"
    /bin/sleep "$1"
    kill -KILL "-$$"
) &
shift
# Reset SIGTERM for ssh, which must not inherit the supervisor's ignore.
(
    trap - TERM
    exec "$@"
) </dev/null 3<&- &
wait "$!"
"#;

#[cfg(unix)]
fn spawn_tunnel(program: &str, args: &[String]) -> std::io::Result<Child> {
    Command::new("/bin/sh")
        .args(["-c", SUPERVISE_TUNNEL, "kode-ssh-supervisor"])
        .arg(TERMINATION_GRACE.as_secs_f64().to_string())
        .arg(program)
        .args(args)
        .process_group(0)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
}

#[cfg(not(unix))]
fn spawn_tunnel(program: &str, args: &[String]) -> std::io::Result<Child> {
    Command::new(program)
        .hide_console()
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
}

#[cfg(unix)]
fn signal_group(pgid: u32, signal: libc::c_int) {
    // SAFETY: pgid comes from a child started in its own group.
    unsafe { libc::kill(-(pgid as libc::pid_t), signal) };
}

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
    #[cfg(unix)]
    owner_pipe: Option<tokio::process::ChildStdin>,
    pub url: String,
}
impl Tunnel {
    fn new(child: Child, url: String) -> Self {
        // Child::wait closes its stdin by default. Hold the write end for the
        // tunnel lifetime so we can also wait for an unexpected SSH exit.
        #[cfg(unix)]
        let (child, owner_pipe) = {
            let mut child = child;
            let owner_pipe = child.stdin.take();
            (child, owner_pipe)
        };
        Self {
            child,
            #[cfg(unix)]
            owner_pipe,
            url,
        }
    }

    pub fn is_alive(&mut self) -> bool {
        let alive = matches!(self.child.try_wait(), Ok(None));
        #[cfg(unix)]
        if !alive {
            // The watchdog still owns group cleanup after the leader exits.
            self.owner_pipe.take();
        }
        alive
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
        let mut tunnel = Self::new(
            spawn_tunnel("ssh", &args.tunnel_args(local_port, config.remote_port))?,
            format!("http://127.0.0.1:{local_port}"),
        );
        for _ in 0..100 {
            if !tunnel.is_alive() {
                bail!("SSH tunnel exited before becoming ready")
            }
            if tokio::net::TcpStream::connect(("127.0.0.1", local_port))
                .await
                .is_ok()
            {
                return Ok(tunnel);
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        tunnel.close().await;
        bail!("SSH tunnel startup timed out")
    }
    pub async fn close(&mut self) {
        #[cfg(unix)]
        {
            let pgid = self.child.id();
            if let Some(pgid) = pgid {
                signal_group(pgid, libc::SIGTERM);
            }
            self.owner_pipe.take();
            if let Some(pgid) = pgid {
                tokio::time::sleep(TERMINATION_GRACE).await;
                signal_group(pgid, libc::SIGKILL);
            }
        }
        #[cfg(not(unix))]
        let _ = self.child.kill().await;
        let _ = self.child.wait().await;
    }
}

#[cfg(unix)]
impl Drop for Tunnel {
    fn drop(&mut self) {
        if let Some(pgid) = self.child.id() {
            signal_group(pgid, libc::SIGTERM);
        }
        // Dropping the write end triggers the watchdog's SIGKILL fallback.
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
    let startup = Tunnel::start_inner(&config, args.any(|arg| arg == "--use-config-port"));
    let shutdown = crate::shutdown_signal();
    tokio::pin!(shutdown);
    let mut tunnel = tokio::select! {
        result = startup => result?,
        _ = rx.recv() => return Ok(()),
        _ = &mut shutdown => return Ok(()),
    };
    println!("{}", serde_json::json!({ "url": tunnel.url }));
    std::io::stdout().flush()?;
    tokio::select! {
        _ = rx.recv() => {}
        _ = &mut shutdown => {}
        result = tunnel.child.wait() => {
            let status = result?;
            bail!("SSH tunnel exited: {status}");
        }
    }
    tunnel.close().await;
    Ok(())
}

#[cfg(all(test, unix))]
pub(crate) mod tests {
    use super::*;
    use std::path::Path;

    const FIXTURE: &str = r#"
trap '' TERM
/bin/sleep 15 &
printf '%s %s\n' "$$" "$!" > "$1"
wait "$!"
"#;

    pub(crate) async fn fixture(path: &Path) -> (Tunnel, [u32; 2]) {
        let tunnel = Tunnel::new(
            spawn_tunnel(
                "/bin/sh",
                &[
                    "-c".into(),
                    FIXTURE.into(),
                    "fixture".into(),
                    path.to_str().unwrap().into(),
                ],
            )
            .unwrap(),
            String::new(),
        );
        let pids = fixture_pids(path).await;
        let group = tunnel.child.id().unwrap() as libc::pid_t;
        for pid in pids {
            assert_eq!(unsafe { libc::getpgid(pid as libc::pid_t) }, group);
        }
        (tunnel, pids)
    }

    async fn fixture_pids(path: &Path) -> [u32; 2] {
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let Ok(line) = std::fs::read_to_string(path) {
                    if let [Ok(ssh), Ok(descendant)] = line
                        .split_whitespace()
                        .map(str::parse)
                        .collect::<Vec<_>>()
                        .as_slice()
                    {
                        return [*ssh, *descendant];
                    }
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("tunnel fixture did not start")
    }

    pub(crate) async fn assert_stopped(pids: [u32; 2]) {
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let alive = pids.iter().any(|pid| {
                    let output = std::process::Command::new("ps")
                        .args(["-o", "stat=", "-p", &pid.to_string()])
                        .output()
                        .unwrap();
                    let state = String::from_utf8_lossy(&output.stdout);
                    output.status.success() && !state.trim_start().starts_with('Z')
                });
                if !alive {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("tunnel processes survived cleanup");
    }

    #[tokio::test]
    async fn close_kills_the_whole_process_group() {
        let dir = tempfile::tempdir().unwrap();
        let (mut tunnel, pids) = fixture(&dir.path().join("pids")).await;
        tunnel.close().await;
        assert!(!tunnel.is_alive());
        assert_stopped(pids).await;
    }

    #[tokio::test]
    async fn drop_kills_the_whole_process_group() {
        let dir = tempfile::tempdir().unwrap();
        let (tunnel, pids) = fixture(&dir.path().join("pids")).await;
        drop(tunnel);
        assert_stopped(pids).await;
    }

    #[tokio::test]
    async fn sigkill_of_tunnel_owner_reclaims_the_group() {
        const FIXTURE_PATH: &str = "KODE_TEST_SSH_OWNER_PIDS";
        if let Some(path) = std::env::var_os(FIXTURE_PATH) {
            let (_tunnel, _) = fixture(Path::new(&path)).await;
            tokio::time::sleep(Duration::from_secs(10)).await;
            return;
        }

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pids");
        let mut owner = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "messaging::ssh::tests::sigkill_of_tunnel_owner_reclaims_the_group",
            ])
            .env(FIXTURE_PATH, &path)
            .stdout(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let pids = fixture_pids(&path).await;
        owner.kill().await.unwrap();
        assert_stopped(pids).await;
    }
}
