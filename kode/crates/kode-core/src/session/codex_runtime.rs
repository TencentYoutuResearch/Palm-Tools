//! Keep a Kode PTY's hooks and tools in its own Codex process environment.

use std::collections::HashMap;
use std::process::{Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use crate::process::HideConsole;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct CodexCliSupport {
    no_daemon: bool,
    config_override: bool,
}

pub(super) fn isolated_args(command: &str, args: &[String]) -> Result<Vec<String>> {
    // A remote server cannot inherit this PTY's KODE_SESSION_ID either.
    if args
        .iter()
        .any(|arg| arg == "--remote" || arg.starts_with("--remote="))
    {
        bail!("Kode Codex sessions require a local process; remove --remote from the backend arguments");
    }
    if args.iter().any(|arg| arg == "--no-daemon") {
        return Ok(args.to_vec());
    }
    let command = crate::pty::resolve_spawn_command(command);
    static SUPPORT: OnceLock<Mutex<HashMap<String, CodexCliSupport>>> = OnceLock::new();
    let cache = SUPPORT.get_or_init(|| Mutex::new(HashMap::new()));
    let cached = cache.lock().unwrap().get(&command).copied();
    let support = match cached {
        Some(support) => support,
        None => {
            let support = inspect_codex_cli(&command)?;
            cache.lock().unwrap().insert(command, support);
            support
        }
    };
    Ok(with_codex_pty_flags(args, support))
}

fn has_update_check_override(args: &[String]) -> bool {
    args.iter()
        .any(|arg| arg.contains("check_for_update_on_startup") || arg == "in_app_updates")
}

fn with_codex_pty_flags(args: &[String], support: CodexCliSupport) -> Vec<String> {
    let mut prefix = Vec::new();
    if support.no_daemon && !args.iter().any(|arg| arg == "--no-daemon") {
        prefix.push("--no-daemon".into());
    }
    // Suppress Codex TUI's blocking "Update available" modal in PTY/headless sessions
    // so API/Mobile input reaches the prompt composer instead of the update picker.
    if support.config_override && !has_update_check_override(args) {
        prefix.push("-c".into());
        prefix.push("check_for_update_on_startup=false".into());
    }
    if prefix.is_empty() {
        return args.to_vec();
    }
    prefix.extend(args.iter().cloned());
    prefix
}

fn inspect_codex_cli(command: &str) -> Result<CodexCliSupport> {
    let mut child = Command::new(command)
        .hide_console()
        .arg("--help")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .context("inspect Codex process isolation support")?;
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        if child.try_wait()?.is_some() {
            let output = child.wait_with_output()?;
            if !output.status.success() {
                bail!("Codex --help failed while checking process isolation support");
            }
            let text = String::from_utf8_lossy(&output.stdout);
            let no_daemon = text.split_whitespace().any(|word| word == "--no-daemon");
            let config_override = no_daemon
                && text
                    .split_whitespace()
                    .any(|word| word == "--config" || word == "--config,");
            return Ok(CodexCliSupport {
                no_daemon,
                config_override,
            });
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            bail!("Codex --help timed out while checking process isolation support");
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn isolation_precedes_resume_and_preserves_older_clis() {
        let args = vec![
            "--model".into(),
            "gpt-test".into(),
            "resume".into(),
            "thread-a".into(),
        ];
        assert_eq!(
            with_codex_pty_flags(
                &args,
                CodexCliSupport {
                    no_daemon: false,
                    config_override: false,
                }
            ),
            args
        );
        let isolated = with_codex_pty_flags(
            &args,
            CodexCliSupport {
                no_daemon: true,
                config_override: true,
            },
        );
        assert_eq!(
            &isolated[..3],
            &[
                "--no-daemon".to_string(),
                "-c".to_string(),
                "check_for_update_on_startup=false".to_string()
            ]
        );
        assert_eq!(&isolated[3..], &args);
        assert_eq!(
            with_codex_pty_flags(
                &isolated,
                CodexCliSupport {
                    no_daemon: true,
                    config_override: true,
                }
            ),
            isolated
        );
    }
}
