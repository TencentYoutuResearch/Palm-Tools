//! Thin synchronous wrappers used only by the self-hosted sync-server deploy.
//! SSH argv comes from `kode_bridge::remote_hosts::ssh` (one policy source).
use kode_bridge::remote_hosts::ssh::{self, SshArgs, SshTarget};
use std::{path::Path, process::{Command, Stdio}};

fn args(host: &str, port: u16) -> Result<SshArgs, String> {
    SshArgs::new(&SshTarget {
        host: host.to_string(),
        port: if port == 0 { 22 } else { port },
        config_file: None,
        use_config_port: false,
    })
    .map_err(|e| e.to_string())
}

pub(crate) fn run_ssh(host: &str, port: u16, command: &str) -> Result<String, String> {
    let argv = args(host, port)?.ssh_args(&["-T"], Some(command));
    let mut cmd = Command::new("ssh");
    cmd.args(argv);
    run_and_capture(cmd, "ssh")
}

pub(crate) fn run_scp(host: &str, port: u16, local: &str, remote: &str) -> Result<String, String> {
    let quoted = format!("\"{}\"", ssh::shell_quote(remote));
    let argv = args(host, port)?.scp_args_with(&["-O"], Path::new(local), &quoted);
    let mut cmd = Command::new("scp");
    cmd.args(argv);
    run_and_capture(cmd, "scp")
}

pub(crate) fn run_and_capture(mut cmd: Command, label: &str) -> Result<String, String> {
    let out = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                format!("{label} binary not found in PATH")
            } else {
                format!("spawn {label}: {e}")
            }
        })?;
    if out.status.success() {
        return Ok(String::from_utf8_lossy(&out.stdout).into_owned());
    }
    let stderr = filter_ssh_noise(&String::from_utf8_lossy(&out.stderr));
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let detail = if !stderr.is_empty() {
        stderr
    } else if !stdout.is_empty() {
        stdout
    } else {
        format!("exited with code {}", out.status.code().unwrap_or(-1))
    };
    Err(detail)
}

/// Drop the known ssh/scp diagnostic banners that are not real failures.
pub(crate) fn filter_ssh_noise(raw: &str) -> String {
    raw.lines()
        .filter(|line| {
            let l = line.trim();
            if l.is_empty() {
                return false;
            }
            !(l.starts_with("Warning: Permanently added ")
                || l.contains("authz success")
                || l.starts_with("authz "))
        })
        .collect::<Vec<_>>()
        .join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shared_args_apply_to_sync_server_ssh() {
        let argv = args("dev.example", 2202).unwrap().ssh_args(&["-T"], Some("id"));
        assert!(argv.windows(2).any(|w| w == ["-o", "StrictHostKeyChecking=accept-new"]));
        assert!(argv.windows(2).any(|w| w == ["-p", "2202"]));
    }

    #[test]
    fn noise_filter_keeps_real_errors() {
        assert_eq!(filter_ssh_noise("Warning: Permanently added '[x]:22' (ED25519) to the list of known hosts.\nauthz success\nPermission denied\n"), "Permission denied");
    }
}
