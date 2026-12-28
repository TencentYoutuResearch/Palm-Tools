//! Extension backend processes.
//!
//! Same contract as the SpecOps sidecar: one JSON ready line on stdout, and
//! the child exits when its held-open stdin reaches EOF, so a crashed or
//! killed GUI never leaves extension servers behind. Before it is ready a
//! backend may print progress lines
//! (`{"type":"kode.extension.progress","message":..,"step":1,"total":3}`,
//! optionally with `"percent"`),
//! which Kode shows while the user waits. Other stdout/stderr lines are kept
//! in a short ring buffer for the Extensions settings page.

use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{mpsc, Arc};
use std::thread;
use std::time::{Duration, Instant};

use kode_core::process::HideConsole;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

use super::manifest::Manifest;

const READY_TYPE: &str = "kode.extension.ready";
const PROGRESS_TYPE: &str = "kode.extension.progress";
const LOG_LINES: usize = 200;

#[derive(Clone, Debug, Serialize)]
pub struct Running {
    /// Origin plus any path/query the backend wants views to start from.
    pub url: String,
    pub pid: u32,
}

/// Startup progress reported by a backend before it is ready.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Progress {
    pub message: String,
    #[serde(default)]
    pub step: Option<u32>,
    #[serde(default)]
    pub total: Option<u32>,
    /// Completion of the current step in 0..=100, when it is measurable
    /// (a download); the UI shows an indeterminate bar otherwise.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub percent: Option<f32>,
}

#[derive(Deserialize)]
struct ProgressLine {
    #[serde(rename = "type")]
    kind: String,
    #[serde(flatten)]
    progress: Progress,
}

#[derive(Deserialize)]
struct Ready {
    #[serde(rename = "type")]
    kind: String,
    protocol_version: u32,
    url: String,
}

struct Managed {
    child: Child,
    stdin: Option<ChildStdin>,
    running: Running,
    on_exit: Option<Box<dyn FnOnce(u32) + Send>>,
}

impl Managed {
    fn stop(&mut self) {
        stop_child(&mut self.child, self.stdin.take());
    }
}

fn stop_child(child: &mut Child, stdin: Option<ChildStdin>) {
    // During startup EOF cancels dependency installation. Once ready it lets
    // the server flush session state and reap its agent children.
    drop(stdin);
    for _ in 0..80 {
        match child.try_wait() {
            Ok(Some(_)) => return,
            Ok(None) => thread::sleep(Duration::from_millis(25)),
            Err(_) => break,
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}

#[derive(Default)]
pub struct Backends {
    running: Arc<Mutex<HashMap<String, Managed>>>,
    /// Serializes start per extension so two views opening at once share one
    /// child instead of racing two.
    starting: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    logs: Mutex<HashMap<String, Arc<Mutex<VecDeque<String>>>>>,
}

pub struct Launch<'a> {
    pub manifest: &'a Manifest,
    pub dir: &'a Path,
    pub data_dir: &'a Path,
    pub env: Vec<(String, String)>,
    /// Environment that is only worth producing for a new child, such as a
    /// freshly minted token (which revokes the previous one).
    pub spawn_env: Option<Box<dyn FnOnce() -> Result<Vec<(String, String)>, String> + 'a>>,
    pub on_exit: Option<Box<dyn FnOnce(u32) + Send>>,
    pub on_progress: Box<dyn Fn(Progress) + Send + 'static>,
}

impl Backends {
    pub fn status(&self, id: &str) -> Option<Running> {
        Self::poll(&self.running, id)
    }

    // Explicit stops remove the entry before closing stdin. Only a child
    // still registered when reaped can trigger recovery.
    fn poll(children: &Mutex<HashMap<String, Managed>>, id: &str) -> Option<Running> {
        let mut children = children.lock();
        let managed = children.get_mut(id)?;
        let Ok(Some(status)) = managed.child.try_wait() else {
            return Some(managed.running.clone());
        };
        let managed = children.remove(id)?;
        drop(children);
        let pid = managed.running.pid;
        tracing::warn!(target: "extension", extension = %id, pid, %status, "extension backend exited unexpectedly");
        if let Some(notify) = managed.on_exit {
            notify(pid);
        }
        None
    }

    pub fn logs(&self, id: &str) -> Vec<String> {
        self.log_buffer(id).lock().iter().cloned().collect()
    }

    fn log_buffer(&self, id: &str) -> Arc<Mutex<VecDeque<String>>> {
        self.logs.lock().entry(id.to_string()).or_default().clone()
    }

    /// Start (or return) the backend. Blocking: call from a blocking task.
    pub fn ensure(&self, launch: Launch<'_>) -> Result<Running, String> {
        let id = launch.manifest.id.clone();
        let gate = self.starting.lock().entry(id.clone()).or_default().clone();
        let _gate = gate.lock();
        if let Some(running) = self.status(&id) {
            return Ok(running);
        }
        let backend = launch
            .manifest
            .backend
            .as_ref()
            .ok_or_else(|| format!("extension {id} has no backend"))?;
        std::fs::create_dir_all(launch.data_dir).map_err(|e| e.to_string())?;
        let spawn_env = match launch.spawn_env {
            Some(produce) => produce()?,
            None => vec![],
        };

        let dsh_locale = (id == "kode.new-ui").then(|| {
            launch.env.iter().find(|(name, _)| name == "KODE_UI_LOCALE")
                .map(|(_, value)| value.as_str()).unwrap_or("system")
        });
        let (program, prepend_bin) = resolve_command(
            dsh_locale, &backend.command, launch.dir, launch.data_dir, &launch.on_progress,
        )?;
        // The env may hold tokens, so it stays out of the log.
        let started = Instant::now();
        tracing::info!(target: "extension", extension = %id, command = %program.display(), ready_timeout_secs = backend.ready_timeout_secs, "starting extension backend");
        let mut command = Command::new(&program).hide_console();
        command
            .args(&backend.args)
            .current_dir(launch.dir)
            .envs(&backend.env)
            .envs(launch.env.iter().map(|(k, v)| (k.as_str(), v.as_str())))
            .envs(spawn_env.iter().map(|(k, v)| (k.as_str(), v.as_str())))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        // Respect both spellings used by proxy-aware tools and retain user exclusions.
        let bypass = loopback_no_proxy(["NO_PROXY", "no_proxy"].map(|name| {
            command.get_envs().find(|(key, _)| *key == name)
                .and_then(|(_, value)| value.map(std::ffi::OsStr::to_os_string))
                .or_else(|| std::env::var_os(name))
                .unwrap_or_default().to_string_lossy().into_owned()
        }));
        command.env("NO_PROXY", &bypass).env("no_proxy", &bypass);
        if id == "kode.new-ui" {
            command.env_remove("NODE_OPTIONS").env_remove("NODE_PATH");
        }
        if let Some(bin_dir) = prepend_bin {
            if let Some(joined) = prepend_path_dir(&bin_dir) {
                command.env("PATH", joined);
            }
        }
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            // Own process group: closing the extension also reaps whatever the
            // backend forked if it ignores EOF.
            command.process_group(0);
        }
        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(error) => {
                let message = format!("failed to start {}: {error}", program.display());
                tracing::warn!(target: "extension", extension = %id, %message, "extension backend did not start");
                return Err(message);
            }
        };

        let log = self.log_buffer(&id);
        log.lock().clear();
        let stdin = child.stdin.take();
        let stdout = child.stdout.take().ok_or("backend stdout unavailable")?;
        let stderr = child.stderr.take();
        let (ready_tx, ready_rx) = mpsc::sync_channel::<Result<String, String>>(1);
        {
            let log = log.clone();
            let id = id.clone();
            let on_progress = launch.on_progress;
            thread::spawn(move || {
                let mut ready_tx = Some(ready_tx);
                for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                    if let Some(progress) = parse_progress(&line) {
                        if ready_tx.is_some() {
                            on_progress(progress.clone());
                        }
                        push(&log, progress.message);
                        continue;
                    }
                    if let Some(tx) = ready_tx.as_ref() {
                        if let Some(result) = parse_ready(&line) {
                            let _ = tx.send(result);
                            ready_tx = None;
                            continue;
                        }
                    }
                    tracing::debug!(target: "extension", extension = %id, "{line}");
                    push(&log, line);
                }
                if let Some(tx) = ready_tx {
                    let _ = tx.send(Err("backend exited before it was ready".into()));
                }
            });
        }
        if let Some(stderr) = stderr {
            let log = log.clone();
            let id = id.clone();
            thread::spawn(move || {
                for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                    tracing::debug!(target: "extension", extension = %id, "{line}");
                    push(&log, line);
                }
            });
        }

        let timeout = Duration::from_secs(backend.ready_timeout_secs.max(1));
        let failure = match ready_rx.recv_timeout(timeout) {
            Ok(Ok(url)) => Ok(url),
            Ok(Err(error)) => Err(error),
            Err(_) => Err(format!("backend was not ready within {}s", timeout.as_secs())),
        };
        let url = match failure {
            Ok(url) => url,
            Err(error) => {
                stop_child(&mut child, stdin);
                tracing::warn!(target: "extension", extension = %id, elapsed_ms = started.elapsed().as_millis() as u64, %error, "extension backend failed to start");
                return Err(with_tail(error, &log));
            }
        };
        let running = Running { url, pid: child.id() };
        // The launch URL can carry a one-time login token.
        tracing::info!(target: "extension", extension = %id, pid = running.pid, elapsed_ms = started.elapsed().as_millis() as u64, "extension backend ready");
        let watch = launch.on_exit.is_some();
        self.running.lock().insert(
            id.clone(),
            Managed {
                child,
                stdin,
                running: running.clone(),
                on_exit: launch.on_exit,
            },
        );
        if watch {
            let children = Arc::downgrade(&self.running);
            let pid = running.pid;
            thread::spawn(move || loop {
                thread::sleep(Duration::from_secs(1));
                let Some(children) = children.upgrade() else { break };
                if Self::poll(&children, &id).is_none_or(|child| child.pid != pid) {
                    break;
                }
            });
        }
        Ok(running)
    }

    pub fn stop(&self, id: &str) {
        let managed = self.running.lock().remove(id);
        if let Some(mut managed) = managed {
            managed.stop();
        }
    }

    pub fn stop_all(&self) {
        let all: Vec<_> = self.running.lock().drain().map(|(_, m)| m).collect();
        for mut managed in all {
            managed.stop();
        }
    }
}

const MANAGED_NODE_VERSION: &str = "24.22.3";
// Keep in sync with integrations/dsh/kode-extension/bin/start.mjs.
const DSH_STARTUP_STEPS: u32 = 6;

fn node_exe_name() -> &'static str {
    if cfg!(windows) {
        "node.exe"
    } else {
        "node"
    }
}

fn parse_node_version(raw: &str) -> Option<(u32, u32, u32)> {
    let trimmed = raw.trim().trim_start_matches('v');
    let mut parts = trimmed.split('.');
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next()?.parse().ok()?;
    let patch_part = parts.next()?.split(|c: char| !c.is_ascii_digit()).next()?;
    let patch = patch_part.parse().ok()?;
    Some((major, minor, patch))
}

/// Versions supported directly by the pinned dsh runtime (matches `start.mjs`).
fn node_supports_dsh(version: (u32, u32, u32)) -> bool {
    let (major, minor, patch) = version;
    (major == 24 && (minor > 22 || (minor == 22 && patch >= 3)))
        || (major == 26 && (minor > 13 || (minor == 13 && patch >= 1)))
        || major > 26
}

fn probe_node_version(program: &Path) -> Option<(u32, u32, u32)> {
    let output = Command::new(program)
        .hide_console()
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH")
        .arg("-v")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    parse_node_version(&String::from_utf8_lossy(&output.stdout))
}

fn loopback_no_proxy(values: [String; 2]) -> String {
    let mut entries = Vec::new();
    for value in values.iter().map(String::as_str).chain(["127.0.0.1,localhost,::1,[::1]"]) {
        for entry in value.split(',').map(str::trim).filter(|entry| !entry.is_empty()) {
            if !entries.contains(&entry) { entries.push(entry); }
        }
    }
    entries.join(",")
}

fn prepend_path_dir(dir: &Path) -> Option<std::ffi::OsString> {
    let mut paths = vec![dir.to_path_buf()];
    if let Some(existing) = std::env::var_os("PATH") {
        paths.extend(std::env::split_paths(&existing));
    }
    std::env::join_paths(paths).ok()
}

fn collect_versioned_nodes(root: &Path, sub_rel: &[&str], out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let mut candidate = entry.path();
        for seg in sub_rel {
            candidate = candidate.join(seg);
        }
        if candidate.is_file() {
            out.push(candidate);
        }
    }
}

fn managed_node_root(data_dir: &Path) -> PathBuf {
    data_dir
        .join("node-runtime")
        .join(format!("v{MANAGED_NODE_VERSION}"))
}

fn managed_node_paths(root: &Path) -> (PathBuf, PathBuf) {
    if cfg!(windows) {
        (root.join(node_exe_name()), root.to_path_buf())
    } else {
        let bin = root.join("bin");
        (bin.join(node_exe_name()), bin)
    }
}

fn node_platform_slug() -> Option<(&'static str, &'static str)> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => Some(("darwin-arm64", "tar.gz")),
        ("macos", "x86_64") => Some(("darwin-x64", "tar.gz")),
        ("linux", "x86_64") => Some(("linux-x64", "tar.gz")),
        ("linux", "aarch64") => Some(("linux-arm64", "tar.gz")),
        ("windows", "x86_64") => Some(("win-x64", "zip")),
        ("windows", "aarch64") => Some(("win-arm64", "zip")),
        _ => None,
    }
}

fn node_download_urls(archive: &str) -> Vec<String> {
    if let Ok(base) = std::env::var("KODE_NODE_DIST_BASE_URL") {
        let trimmed = base.trim().trim_end_matches('/');
        if !trimmed.is_empty() {
            return vec![format!("{trimmed}/v{MANAGED_NODE_VERSION}/{archive}")];
        }
    }
    vec![
        format!("https://nodejs.org/dist/v{MANAGED_NODE_VERSION}/{archive}"),
        format!("https://npmmirror.com/mirrors/node/v{MANAGED_NODE_VERSION}/{archive}"),
    ]
}

/// `Content-Length` of the final response after redirects, if the server
/// reports one. Only used to scale the download progress bar.
#[cfg(unix)]
fn remote_size(url: &str) -> Option<u64> {
    let output = Command::new("curl")
        .hide_console()
        .args(["-fsSIL", "--connect-timeout", "10", "--max-time", "20"])
        .arg(url)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    // Each redirect hop prints its own headers; the last length wins.
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter_map(|line| {
            let (name, value) = line.split_once(':')?;
            if !name.trim().eq_ignore_ascii_case("content-length") {
                return None;
            }
            value.trim().parse::<u64>().ok()
        })
        .last()
        .filter(|size| *size > 0)
}

/// Downloads `url` to `dest`, reporting `(bytes so far, total if known)`.
fn download_file(url: &str, dest: &Path, on_bytes: &dyn Fn(u64, Option<u64>)) -> Result<(), String> {
    #[cfg(unix)]
    {
        let total = remote_size(url);
        let mut child = Command::new("curl")
            .hide_console()
            .args(["-fsSL", "--retry", "2", "--connect-timeout", "15", "-o"])
            .arg(dest)
            .arg(url)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("failed to run curl: {e}"))?;
        // curl writes straight into `dest`, so its size is the progress.
        let status = loop {
            match child.try_wait() {
                Ok(Some(status)) => break status,
                Ok(None) => {
                    on_bytes(std::fs::metadata(dest).map(|m| m.len()).unwrap_or(0), total);
                    thread::sleep(Duration::from_millis(250));
                }
                Err(e) => return Err(format!("failed to wait for curl: {e}")),
            }
        };
        let output = child
            .wait_with_output()
            .map_err(|e| format!("failed to read curl output: {e}"))?;
        if !status.success() {
            let err = String::from_utf8_lossy(&output.stderr).trim().to_string();
            return Err(if err.is_empty() {
                format!("curl exited with {status}")
            } else {
                err
            });
        }
        Ok(())
    }
    #[cfg(windows)]
    {
        let _ = on_bytes;
        let script = format!(
            "$ProgressPreference='SilentlyContinue'; Invoke-WebRequest -UseBasicParsing -Uri '{}' -OutFile '{}'",
            url.replace('\'', "''"),
            dest.display().to_string().replace('\'', "''"),
        );
        let output = Command::new("powershell")
            .hide_console()
            .args(["-NoProfile", "-NonInteractive", "-Command", &script])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .output()
            .map_err(|e| format!("failed to run powershell: {e}"))?;
        if !output.status.success() {
            let err = String::from_utf8_lossy(&output.stderr).trim().to_string();
            return Err(if err.is_empty() {
                format!("powershell download exited with {}", output.status)
            } else {
                err
            });
        }
        Ok(())
    }
}

fn extract_archive(archive: &Path, dest: &Path, ext: &str) -> Result<(), String> {
    if ext == "tar.gz" {
        let output = Command::new("tar")
            .hide_console()
            .arg("-xzf")
            .arg(archive)
            .arg("-C")
            .arg(dest)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .output()
            .map_err(|e| format!("failed to run tar: {e}"))?;
        if !output.status.success() {
            let err = String::from_utf8_lossy(&output.stderr).trim().to_string();
            return Err(format!("tar extract failed: {err}"));
        }
        return Ok(());
    }
    #[cfg(windows)]
    {
        let script = format!(
            "$ProgressPreference='SilentlyContinue'; Expand-Archive -LiteralPath '{}' -DestinationPath '{}' -Force",
            archive.display().to_string().replace('\'', "''"),
            dest.display().to_string().replace('\'', "''"),
        );
        let output = Command::new("powershell")
            .hide_console()
            .args(["-NoProfile", "-NonInteractive", "-Command", &script])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .output()
            .map_err(|e| format!("failed to run Expand-Archive: {e}"))?;
        if !output.status.success() {
            let err = String::from_utf8_lossy(&output.stderr).trim().to_string();
            return Err(format!("zip extract failed: {err}"));
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        Err(format!("unsupported archive extension: {ext}"))
    }
}

fn provision_managed_node(
    data_dir: &Path,
    steps: u32,
    chinese: bool,
    on_progress: &(dyn Fn(Progress) + Send + 'static),
) -> Result<(PathBuf, PathBuf), String> {
    let target = managed_node_root(data_dir);
    let (target_node, target_bin) = managed_node_paths(&target);
    if target_node.is_file()
        && probe_node_version(&target_node).is_some_and(node_supports_dsh)
    {
        return Ok((target_node, target_bin));
    }

    let (slug, ext) = node_platform_slug().ok_or_else(|| {
        format!(
            "unsupported platform for automatic Node.js {MANAGED_NODE_VERSION} install ({}/{})",
            std::env::consts::OS,
            std::env::consts::ARCH
        )
    })?;
    let folder_name = format!("node-v{MANAGED_NODE_VERSION}-{slug}");
    let archive_name = format!("{folder_name}.{ext}");

    let message = if chinese {
        format!("正在下载 Node.js {MANAGED_NODE_VERSION} 运行环境（仅首次）")
    } else {
        format!("Downloading Node.js {MANAGED_NODE_VERSION} for first use")
    };
    on_progress(Progress {
        message: message.clone(),
        step: Some(1),
        total: Some(steps),
        percent: None,
    });

    let parent = target.parent().unwrap_or(data_dir);
    std::fs::create_dir_all(parent).map_err(|e| format!("create node-runtime dir: {e}"))?;
    let staging = parent.join(format!(".staging-{}", uuid::Uuid::new_v4().simple()));
    std::fs::create_dir_all(&staging).map_err(|e| format!("create staging dir: {e}"))?;

    let result = (|| -> Result<(PathBuf, PathBuf), String> {
        let archive_path = staging.join(&archive_name);
        let mut last_err = String::new();
        let mut downloaded = false;
        for url in node_download_urls(&archive_name) {
            tracing::info!(target: "extension", %url, "downloading managed Node.js runtime");
            let report = |done: u64, total: Option<u64>| {
                let mb = |bytes: u64| bytes as f64 / 1_048_576.0;
                on_progress(Progress {
                    message: match total {
                        Some(total) => format!("{message} · {:.1} / {:.1} MB", mb(done), mb(total)),
                        None => format!("{message} · {:.1} MB", mb(done)),
                    },
                    step: Some(1),
                    total: Some(steps),
                    percent: total.map(|total| (done as f64 * 100.0 / total as f64).min(100.0) as f32),
                });
            };
            match download_file(&url, &archive_path, &report) {
                Ok(()) => {
                    downloaded = true;
                    break;
                }
                Err(error) => {
                    tracing::warn!(target: "extension", %url, %error, "managed Node.js download mirror failed");
                    last_err = error;
                }
            }
        }
        if !downloaded {
            return Err(if chinese {
                format!("自动安装 Node.js {MANAGED_NODE_VERSION} 失败（{last_err}）。请检查网络或手动安装 Node.js >= {MANAGED_NODE_VERSION}。")
            } else {
                format!("Could not install Node.js {MANAGED_NODE_VERSION} ({last_err}). Check your connection or install Node.js {MANAGED_NODE_VERSION} or later.")
            });
        }

        on_progress(Progress {
            message: if chinese {
                format!("正在解压 Node.js {MANAGED_NODE_VERSION} 运行环境")
            } else {
                format!("Extracting Node.js {MANAGED_NODE_VERSION}")
            },
            step: Some(1),
            total: Some(steps),
            percent: None,
        });
        extract_archive(&archive_path, &staging, ext)?;
        let extracted = staging.join(&folder_name);
        let (staged_node, _) = managed_node_paths(&extracted);
        if !staged_node.is_file()
            || !probe_node_version(&staged_node).is_some_and(node_supports_dsh)
        {
            return Err(if chinese {
                format!("下载的 Node.js {MANAGED_NODE_VERSION} 运行环境校验失败")
            } else {
                format!("The downloaded Node.js {MANAGED_NODE_VERSION} runtime failed verification")
            });
        }

        if target.exists() {
            let _ = std::fs::remove_dir_all(&target);
        }
        if let Err(rename_err) = std::fs::rename(&extracted, &target) {
            // Another concurrent process may have finished installing into `target`.
            if target_node.is_file()
                && probe_node_version(&target_node).is_some_and(node_supports_dsh)
            {
                return Ok((target_node.clone(), target_bin.clone()));
            }
            return Err(format!("install managed Node.js: {rename_err}"));
        }
        Ok((target_node.clone(), target_bin.clone()))
    })();

    let _ = std::fs::remove_dir_all(&staging);
    result
}

fn discover_modern_node(data_dir: &Path) -> Option<(PathBuf, Option<PathBuf>)> {
    let exe = node_exe_name();
    // 1. Prefer an already-provisioned standalone Node 24 owned by this extension.
    let managed = managed_node_root(data_dir);
    let (managed_node, managed_bin) = managed_node_paths(&managed);
    if managed_node.is_file()
        && probe_node_version(&managed_node).is_some_and(node_supports_dsh)
    {
        return Some((managed_node, Some(managed_bin)));
    }

    // 2. Also reuse legacy private Node 24 installed by `start.mjs` if present.
    let legacy_bin = data_dir
        .join("node-24")
        .join("node_modules")
        .join("node")
        .join("bin");
    let legacy_node = legacy_bin.join(exe);
    let legacy_version = legacy_bin.parent()
        .and_then(|dir| std::fs::read(dir.join("package.json")).ok())
        .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
        .and_then(|manifest| manifest["version"].as_str().map(str::to_owned));
    if legacy_version.as_deref() == Some(MANAGED_NODE_VERSION)
        && legacy_node.is_file()
        && probe_node_version(&legacy_node).is_some_and(node_supports_dsh)
    {
        return Some((legacy_node, Some(legacy_bin)));
    }

    // 3. Fast path: default `node` on PATH already satisfies dsh.
    if probe_node_version(Path::new(exe)).is_some_and(node_supports_dsh) {
        return Some((PathBuf::from(exe), None));
    }

    // 4. Scan common Node version managers and Homebrew prefixes.
    let mut candidates = Vec::new();
    if let Some(home) = dirs::home_dir() {
        #[cfg(unix)]
        {
            collect_versioned_nodes(&home.join(".nvm/versions/node"), &["bin", exe], &mut candidates);
            collect_versioned_nodes(&home.join(".fnm/node-versions"), &["installation", "bin", exe], &mut candidates);
            collect_versioned_nodes(&home.join(".local/share/fnm/node-versions"), &["installation", "bin", exe], &mut candidates);
            collect_versioned_nodes(
                &home.join("Library/Application Support/fnm/node-versions"),
                &["installation", "bin", exe],
                &mut candidates,
            );
            collect_versioned_nodes(&home.join(".volta/tools/image/node"), &["bin", exe], &mut candidates);
            collect_versioned_nodes(&home.join(".local/share/mise/installs/node"), &["bin", exe], &mut candidates);
            collect_versioned_nodes(&home.join(".asdf/installs/nodejs"), &["bin", exe], &mut candidates);
            for fixed in [
                "/opt/homebrew/opt/node@24/bin/node",
                "/opt/homebrew/bin/node",
                "/usr/local/opt/node@24/bin/node",
                "/usr/local/bin/node",
            ] {
                let path = PathBuf::from(fixed);
                if path.is_file() {
                    candidates.push(path);
                }
            }
        }
        #[cfg(windows)]
        {
            collect_versioned_nodes(&home.join(".volta/tools/image/node"), &[exe], &mut candidates);
            collect_versioned_nodes(&home.join(".fnm/node-versions"), &["installation", exe], &mut candidates);
            if let Some(nvm_home) = std::env::var_os("NVM_HOME") {
                collect_versioned_nodes(Path::new(&nvm_home), &[exe], &mut candidates);
            }
        }
    }

    candidates
        .into_iter()
        .filter_map(|path| {
            let version = probe_node_version(&path)?;
            node_supports_dsh(version).then_some((version, path))
        })
        .max_by_key(|(version, _)| *version)
        .map(|(_, path)| {
            let bin_dir = path.parent().map(Path::to_path_buf);
            (path, bin_dir)
        })
}

fn use_chinese(locale: &str) -> bool {
    match locale {
        "en" => false,
        "zh-CN" => true,
        _ => ["LC_ALL", "LC_MESSAGES", "LANG"]
            .iter()
            .filter_map(|name| std::env::var(name).ok())
            .find(|value| !value.is_empty())
            .is_some_and(|value| value.to_ascii_lowercase().starts_with("zh")),
    }
}

fn resolve_command(
    dsh_locale: Option<&str>,
    command: &str,
    dir: &Path,
    data_dir: &Path,
    on_progress: &(dyn Fn(Progress) + Send + 'static),
) -> Result<(PathBuf, Option<PathBuf>), String> {
    if command.starts_with("./") || command.starts_with("../") {
        return Ok((dir.join(command), None));
    }
    if command == "node" {
        let chinese = dsh_locale.map(use_chinese).unwrap_or(true);
        let steps = if dsh_locale.is_some() {
            on_progress(Progress {
                message: if chinese {
                    "正在检查 DSH 所需的 Node.js 版本"
                } else {
                    "Checking the Node.js version required by DSH"
                }.into(),
                step: Some(1),
                total: Some(DSH_STARTUP_STEPS),
                percent: None,
            });
            DSH_STARTUP_STEPS
        } else {
            4
        };
        if let Some(found) = discover_modern_node(data_dir) {
            return Ok(found);
        }
        // Automatically provision a private standalone Node 24 runtime (with npm)
        // when the system has no Node or an older Node version.
        match provision_managed_node(data_dir, steps, chinese, on_progress) {
            Ok((node, bin_dir)) => return Ok((node, Some(bin_dir))),
            Err(error) => {
                // If an older system `node` >= 18 exists, let `start.mjs` attempt its
                // npm fallback; otherwise surface the provisioning error directly.
                if probe_node_version(Path::new(node_exe_name()))
                    .is_some_and(|(major, _, _)| major >= 18)
                {
                    tracing::warn!(target: "extension", %error, "managed Node.js download failed; falling back to system node");
                    return Ok((PathBuf::from(command), None));
                }
                return Err(error);
            }
        }
    }
    // Bare names resolve on PATH, which `fix_path_env` already
    // extended to the login shell's PATH at startup.
    Ok((PathBuf::from(command), None))
}

fn parse_progress(line: &str) -> Option<Progress> {
    let line: ProgressLine = serde_json::from_str(line.trim()).ok()?;
    (line.kind == PROGRESS_TYPE).then_some(line.progress)
}

fn parse_ready(line: &str) -> Option<Result<String, String>> {
    let ready: Ready = serde_json::from_str(line.trim()).ok()?;
    if ready.kind != READY_TYPE {
        return None;
    }
    if ready.protocol_version != 1 {
        return Some(Err(format!(
            "unsupported ready protocol {}",
            ready.protocol_version
        )));
    }
    Some(validate_url(&ready.url).map(|_| ready.url))
}

/// Views load this URL in a webview with no other origin checks, so only
/// accept plain loopback HTTP.
pub fn validate_url(raw: &str) -> Result<url::Url, String> {
    let url = url::Url::parse(raw).map_err(|e| format!("invalid ready url: {e}"))?;
    let loopback = matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"));
    if url.scheme() != "http" || !loopback || !url.username().is_empty() {
        return Err("extension views must be served from loopback http".into());
    }
    Ok(url)
}

fn push(log: &Mutex<VecDeque<String>>, line: String) {
    let mut log = log.lock();
    if log.len() == LOG_LINES {
        log.pop_front();
    }
    log.push_back(line);
}

fn with_tail(error: String, log: &Mutex<VecDeque<String>>) -> String {
    let log = log.lock();
    let tail: Vec<_> = log.iter().rev().take(8).rev().cloned().collect();
    if tail.is_empty() {
        error
    } else {
        format!("{error}\n{}", tail.join("\n"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extension_proxy_exclusions_keep_both_spellings_and_add_loopback() {
        assert_eq!(
            loopback_no_proxy(["example.com,localhost".into(), "internal, example.com".into()]),
            "example.com,localhost,internal,127.0.0.1,::1,[::1]"
        );
    }

    #[cfg(unix)]
    #[test]
    fn ready_timeout_gives_installer_eof_to_release_its_lock() {
        let dir = tempfile::tempdir().unwrap();
        let manifest: Manifest = serde_json::from_value(serde_json::json!({
            "schema": "kode.extension/v1",
            "id": "fixture", "name": "Fixture", "version": "0.0.1",
            "backend": {
                "command": "sh",
                "args": ["-c", "read -r line || echo done > cleanup"],
                "ready_timeout_secs": 1
            }
        }))
        .unwrap();
        let result = Backends::default().ensure(Launch {
            manifest: &manifest,
            dir: dir.path(),
            data_dir: dir.path(),
            env: vec![],
            spawn_env: None,
            on_exit: None,
            on_progress: Box::new(|_| {}),
        });
        assert!(result.unwrap_err().contains("not ready within 1s"));
        assert_eq!(std::fs::read_to_string(dir.path().join("cleanup")).unwrap(), "done\n");
    }

    #[test]
    fn progress_lines_are_recognised() {
        let progress = parse_progress(
            r#"{"type":"kode.extension.progress","message":"Installing","step":1,"total":3}"#,
        )
        .unwrap();
        assert_eq!((progress.message.as_str(), progress.step, progress.total), ("Installing", Some(1), Some(3)));
        assert!(parse_progress(r#"{"type":"kode.extension.ready","protocol_version":1,"url":"x"}"#).is_none());
        assert!(parse_progress("plain output").is_none());
    }

    #[test]
    fn ready_line_must_be_loopback_http() {
        assert!(parse_ready("dsh starting...").is_none());
        assert!(parse_ready(r#"{"type":"other","protocol_version":1,"url":"x"}"#).is_none());
        let ok = parse_ready(
            r#"{"type":"kode.extension.ready","protocol_version":1,"url":"http://127.0.0.1:4000/?t=1"}"#,
        );
        assert_eq!(ok, Some(Ok("http://127.0.0.1:4000/?t=1".into())));
        let remote = parse_ready(
            r#"{"type":"kode.extension.ready","protocol_version":1,"url":"https://example.com/"}"#,
        );
        assert!(matches!(remote, Some(Err(_))));
    }

    #[test]
    fn node_version_parsing_and_minimum_check() {
        assert_eq!(parse_node_version("v24.22.3\n"), Some((24, 22, 3)));
        assert_eq!(parse_node_version("v20.18.1-nightly.1"), Some((20, 18, 1)));
        assert_eq!(parse_node_version("not-a-version"), None);
        assert!(node_supports_dsh((24, 22, 3)));
        assert!(node_supports_dsh((24, 23, 0)));
        assert!(node_supports_dsh((26, 13, 1)));
        assert!(node_supports_dsh((27, 0, 0)));
        assert!(!node_supports_dsh((24, 22, 2)));
        assert!(!node_supports_dsh((24, 9, 0)));
        assert!(!node_supports_dsh((22, 14, 0)));
        assert!(!node_supports_dsh((18, 20, 4)));
        assert!(!node_supports_dsh((25, 0, 0)));
    }

    #[cfg(unix)]
    #[test]
    fn discover_modern_node_prefers_managed_runtime() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let root = managed_node_root(dir.path());
        let (node_path, bin_dir) = managed_node_paths(&root);
        std::fs::create_dir_all(&bin_dir).unwrap();
        std::fs::write(&node_path, "#!/bin/sh\necho v24.22.3\n").unwrap();
        std::fs::set_permissions(&node_path, std::fs::Permissions::from_mode(0o755)).unwrap();

        let (found, found_bin) = discover_modern_node(dir.path()).expect("should find managed node");
        assert_eq!(found, node_path);
        assert_eq!(found_bin, Some(bin_dir));
    }

    #[cfg(unix)]
    #[test]
    fn dsh_forwards_node_and_launcher_progress_in_order_before_ready() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let (node, bin) = managed_node_paths(&managed_node_root(dir.path()));
        std::fs::create_dir_all(bin).unwrap();
        std::fs::write(&node, r#"#!/bin/sh
if [ "$1" = "-v" ]; then echo v24.22.3; exit 0; fi
echo '{"type":"kode.extension.progress","step":4,"total":6,"message":"Updating"}'
echo '{"type":"kode.extension.progress","step":4,"total":6,"message":"Verifying"}'
echo '{"type":"kode.extension.ready","protocol_version":1,"url":"http://127.0.0.1:4000/?token=fixture"}'
echo '{"type":"kode.extension.progress","step":6,"total":6,"message":"Late"}'
read -r line
"#).unwrap();
        std::fs::set_permissions(node, std::fs::Permissions::from_mode(0o755)).unwrap();
        for (id, locale) in [("kode.new-ui", "en"), ("kode.new-ui", "zh-CN"), ("fixture", "en")] {
            let manifest: Manifest = serde_json::from_value(serde_json::json!({
                "schema": "kode.extension/v1", "id": id, "name": "Fixture", "version": "0.0.1",
                "backend": {"command": "node", "args": [], "ready_timeout_secs": 5}
            })).unwrap();
            let backends = Backends::default();
            let (tx, rx) = mpsc::channel();
            let (exit_tx, exit_rx) = mpsc::channel();
            let running = backends.ensure(Launch {
                manifest: &manifest,
                dir: dir.path(),
                data_dir: dir.path(),
                env: vec![("KODE_UI_LOCALE".into(), locale.into())],
                spawn_env: None,
                on_exit: Some(Box::new(move |pid| exit_tx.send(pid).unwrap())),
                on_progress: Box::new(move |progress| tx.send(progress).unwrap()),
            }).unwrap();
            if locale == "zh-CN" {
                backends.running.lock().get_mut(id).unwrap().child.kill().unwrap();
                assert_eq!(exit_rx.recv_timeout(Duration::from_secs(5)).unwrap(), running.pid);
                assert!(backends.status(id).is_none());
            } else {
                backends.stop(id);
            }
            assert!(matches!(exit_rx.try_recv(), Err(mpsc::TryRecvError::Disconnected)));
            if id == "kode.new-ui" {
                let probe = rx.try_recv().unwrap();
                assert_eq!((probe.step, probe.total), (Some(1), Some(6)));
                assert!(probe.message.contains("Node.js"));
                assert!(probe.message.starts_with(if locale == "en" { "Checking" } else { "正在检查" }));
            }
            assert_eq!(rx.try_recv().unwrap().message, "Updating");
            assert_eq!(rx.try_recv().unwrap().message, "Verifying");
            assert!(rx.try_recv().is_err());
            assert!(backends.logs(id).iter().all(|line| !line.contains("token=")));
        }
    }
}
