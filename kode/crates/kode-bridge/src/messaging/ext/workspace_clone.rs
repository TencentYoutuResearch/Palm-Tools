use anyhow::{Result, anyhow, bail};
use std::path::{Component, Path};
use std::time::Duration;

fn origin_key(url: &str) -> &str {
    let url = url.trim().trim_end_matches('/');
    url.strip_suffix(".git").unwrap_or(url)
}

// Returns true if a checkout must be created.
pub(super) fn validate(url: &str, path: &Path) -> Result<bool> {
    let network = ["https://", "http://", "ssh://"].iter().any(|prefix| {
        url.strip_prefix(prefix)
            .is_some_and(|rest| !rest.is_empty() && !rest.starts_with('/'))
    }) || url
        .strip_prefix("git@")
        .and_then(|rest| rest.split_once(':'))
        .is_some_and(|(host, repo)| !host.is_empty() && !repo.is_empty());
    let fixture = cfg!(test) && Path::new(url).is_absolute();
    if !(network || fixture) || url.chars().any(|c| c.is_control() || c.is_whitespace()) {
        bail!("unsupported Git repository URL");
    }
    let home = dirs::home_dir().ok_or_else(|| anyhow!("home directory unavailable"))?;
    let parent = path
        .parent()
        .filter(|_| path.is_absolute() && path != home)
        .ok_or_else(|| anyhow!("invalid Git checkout path"))?;
    if path.components().any(|part| part == Component::ParentDir) {
        bail!("Git checkout path cannot contain parent traversal");
    }
    if !parent.is_dir() {
        let ancestor = parent
            .ancestors()
            .find(|candidate| candidate.is_dir())
            .ok_or_else(|| anyhow!("checkout parent directory unavailable"))?;
        if !parent.starts_with(&home) || !ancestor.canonicalize()?.starts_with(home.canonicalize()?)
        {
            bail!("checkout parent must exist or be creatable within the home directory");
        }
    }
    match path.symlink_metadata() {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(true),
        Err(error) => return Err(error.into()),
        Ok(metadata) if !metadata.is_dir() => bail!("checkout destination is not a directory"),
        Ok(_) => {}
    }
    if path.read_dir()?.next().is_none() {
        return Ok(true);
    }
    if path.join(".git").exists() {
        let origin = std::process::Command::new("git")
            .current_dir(path)
            .args(["config", "--local", "--get", "remote.origin.url"])
            .output()?;
        if origin.status.success()
            && origin_key(&String::from_utf8_lossy(&origin.stdout)) == origin_key(url)
        {
            return Ok(false);
        }
    }
    bail!(
        "checkout destination already contains other content: {}",
        path.display()
    )
}

pub(super) fn checkout(url: &str, path: &Path) -> Result<()> {
    if !validate(url, path)? {
        return Ok(());
    }
    std::fs::create_dir_all(path.parent().unwrap())?;
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?
        .block_on(async {
            let output = tokio::time::timeout(
                Duration::from_secs(300),
                tokio::process::Command::new("git")
                    .args([
                        "-c",
                        "protocol.allow=never",
                        "-c",
                        "protocol.https.allow=always",
                        "-c",
                        "protocol.http.allow=always",
                        "-c",
                        "protocol.ssh.allow=always",
                        "-c",
                        if cfg!(test) {
                            "protocol.file.allow=always"
                        } else {
                            "protocol.file.allow=never"
                        },
                        "clone",
                        "--",
                        url,
                    ])
                    .arg(path)
                    .env("GIT_TERMINAL_PROMPT", "0")
                    .kill_on_drop(true)
                    .output(),
            )
            .await
            .map_err(|_| anyhow!("Git clone timed out after 300 seconds"))??;
            if !output.status.success() {
                let error = String::from_utf8_lossy(&output.stderr);
                bail!(
                    "Git clone failed: {}",
                    error.trim().chars().take(2000).collect::<String>()
                );
            }
            Ok(())
        })
}
