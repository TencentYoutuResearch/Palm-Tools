//! Read-only subscription quota probes. Never expose raw provider responses.
use crate::cursor_auth;
use kode_core::config::Config;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    sync::{atomic::{AtomicBool, Ordering}, OnceLock},
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::Command,
    sync::Mutex,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BackendQuotaSnapshot {
    pub fetched_at_ms: i64,
    pub backends: Vec<BackendQuota>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BackendQuota {
    pub backend: String,
    pub source: String,
    pub plan: Option<String>,
    pub status: String,
    pub method: String,
    pub windows: Vec<QuotaWindow>,
    pub credits: Option<QuotaCredits>,
    pub message: Option<String>,
    pub updated_at_ms: i64,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QuotaWindow {
    pub id: String,
    pub label: String,
    pub group: Option<String>,
    pub used_percent: f64,
    pub remaining_percent: f64,
    pub used: Option<u64>,
    pub limit: Option<u64>,
    pub window_minutes: Option<u64>,
    pub resets_at_ms: Option<i64>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QuotaCredits {
    pub unlimited: bool,
    pub balance: Option<String>,
    pub used: Option<f64>,
    pub limit: Option<f64>,
}
pub use kode_relay_protocol::ModelQuotaQuery as QuotaQuery;
fn now() -> i64 {
    chrono::Utc::now().timestamp_millis()
}
fn reset(v: &Value) -> Option<i64> {
    if let Some(n) = v.as_i64().or_else(|| v.as_str()?.parse::<i64>().ok()) {
        return Some(if n < 100_000_000_000 {
            n.saturating_mul(1000)
        } else {
            n
        });
    }
    let text = v.as_str()?;
    chrono::DateTime::parse_from_rfc3339(text)
        .ok()
        .map(|t| t.timestamp_millis())
        .or_else(|| {
            chrono::NaiveDate::parse_from_str(text, "%Y-%m-%d")
                .ok()?
                .and_hms_opt(0, 0, 0)
                .map(|t| t.and_utc().timestamp_millis())
        })
}
fn string(v: &Value) -> Option<String> {
    v.as_str()
        .filter(|s| !s.trim().is_empty())
        .map(str::to_owned)
}
fn window(
    id: String,
    label: String,
    group: Option<String>,
    used: f64,
    minutes: Option<u64>,
    at: Option<i64>,
) -> QuotaWindow {
    QuotaWindow {
        id,
        label,
        group,
        used_percent: used.max(0.),
        remaining_percent: (100. - used).clamp(0., 100.),
        used: None,
        limit: None,
        window_minutes: minutes,
        resets_at_ms: at,
    }
}
fn quota(backend: &str, method: &str) -> BackendQuota {
    BackendQuota {
        backend: backend.into(),
        source: "local".into(),
        plan: None,
        status: "ok".into(),
        method: method.into(),
        windows: vec![],
        credits: None,
        message: None,
        updated_at_ms: now(),
    }
}
fn codex_parse(backend: &str, v: &Value) -> Option<BackendQuota> {
    let mut q = quota(backend, "rpc");
    let main = &v["rateLimits"];
    q.plan = string(&main["planType"]);
    if v["ordinaryUsageAllowed"].as_bool() == Some(false) {
        q.message = Some("Ordinary usage currently unavailable".into());
    }
    let c = &main["credits"];
    if c.is_object() {
        q.credits = Some(QuotaCredits {
            unlimited: c["unlimited"].as_bool().unwrap_or(false),
            balance: c["balance"]
                .as_str()
                .filter(|s| s.parse::<f64>().is_ok())
                .map(str::to_owned),
            used: None,
            limit: None,
        });
    }
    let mut pools: Vec<(&str, &Value)> = v["rateLimitsByLimitId"]
        .as_object()
        .into_iter()
        .flatten()
        .map(|(k, v)| (k.as_str(), v))
        .collect();
    if pools.is_empty() {
        pools.push(("codex", main));
    }
    for (id, pool) in pools {
        for key in ["primary", "secondary"] {
            let w = &pool[key];
            let Some(used) = w["usedPercent"].as_f64() else {
                continue;
            };
            let mins = w["windowDurationMins"].as_u64();
            let label = match mins {
                Some(300) => "5h Session".into(),
                Some(10080) => "Weekly".into(),
                Some(43200) => "Monthly".into(),
                Some(n) => format!("{n}m"),
                None => key.into(),
            };
            q.windows.push(window(
                format!("{id}-{key}"),
                label,
                string(&pool["limitName"]).or_else(|| Some(id.into())),
                used,
                mins,
                reset(&w["resetsAt"]),
            ));
        }
    }
    (!q.windows.is_empty()).then_some(q)
}
fn agy_parse(v: &Value) -> Option<BackendQuota> {
    let mut q = quota("antigravity", "cli");
    let data = v.pointer("/command/data").unwrap_or(v);
    q.plan = ["plan", "tier", "plan_name", "subscription_tier"]
        .into_iter()
        .find_map(|field| string(&data[field]));
    let credit = &data["credits"];
    if credit.is_object() {
        q.credits = Some(QuotaCredits {
            unlimited: credit["unlimited"].as_bool().unwrap_or(false),
            balance: credit["balance"]
                .as_str()
                .filter(|s| s.parse::<f64>().is_ok())
                .map(str::to_owned),
            used: credit["used"].as_f64(),
            limit: credit["limit"].as_f64(),
        });
    }
    let standalone = json!({"buckets":data.get("buckets").or_else(||data.get("models"))});
    let groups = data["groups"]
        .as_array()
        .map(|g| g.iter().collect::<Vec<_>>())
        .unwrap_or_else(|| vec![&standalone]);
    for group in groups {
        for b in group["buckets"].as_array().into_iter().flatten() {
            let at = reset(b.get("reset_time").unwrap_or(&b["resetTime"]));
            let Some(f) = b
                .get("remaining_fraction")
                .or_else(|| b.get("remainingFraction"))
                .and_then(Value::as_f64)
                .or_else(|| at.map(|_| 0.))
            else {
                continue;
            };
            let label = string(&b["name"])
                .or_else(|| string(&b["window"]))
                .unwrap_or("Usage".into());
            q.windows.push(window(
                string(&b["id"]).unwrap_or_else(|| format!("bucket-{}", q.windows.len())),
                label,
                string(&group["name"]),
                100. - f.clamp(0., 1.) * 100.,
                match b["window"].as_str() {
                    Some("5h") => Some(300),
                    Some("weekly" | "7d") => Some(10080),
                    _ => None,
                },
                at,
            ));
        }
    }
    (!q.windows.is_empty()).then_some(q)
}
fn executable(name: &str) -> Option<PathBuf> {
    std::env::var_os("PATH")
        .into_iter()
        .flat_map(|p| std::env::split_paths(&p).collect::<Vec<_>>())
        .chain(dirs::home_dir().map(|h| h.join(".local/bin")))
        .map(|p| p.join(name))
        .find(|p| p.is_file())
}
fn backend_executable(
    config: &Config,
    backend: &str,
    default: &str,
    lookup: impl Fn(&str) -> Option<PathBuf>,
) -> Option<PathBuf> {
    config
        .backends
        .get(backend)
        .map(|b| b.command.as_str())
        .filter(|cmd| !cmd.is_empty() && *cmd != default)
        .and_then(|cmd| {
            let path = Path::new(cmd);
            if path.is_absolute() {
                path.is_file().then(|| path.to_path_buf())
            } else {
                lookup(cmd)
            }
        })
        .or_else(|| lookup(default))
}
fn command(path: PathBuf) -> Command {
    let mut c = Command::new(path);
    c.kill_on_drop(true).stderr(std::process::Stdio::null());
    #[cfg(windows)]
    c.creation_flags(0x08000000);
    c
}
async fn rpc_read(
    lines: &mut tokio::io::Lines<impl tokio::io::AsyncBufRead + Unpin>,
    id: i64,
) -> Option<Value> {
    while let Ok(Some(line)) = lines.next_line().await {
        if let Ok(v) = serde_json::from_str::<Value>(&line) {
            if v["id"].as_i64() == Some(id) {
                return v.get("result").cloned().or_else(|| {
                    (v["error"]["code"].as_i64() == Some(429)).then(|| json!({"rateLimited":true}))
                });
            }
        }
    }
    None
}
fn codex_quota_home(home: &Path, backend: &str, inherited: Option<&Path>) -> PathBuf {
    let tcodex_home = home.join(".tcodex");
    if backend == "tcodex" {
        return tcodex_home;
    }
    // A workbench started from TCodex can inherit its config directory.
    // Don't read those credentials or cached windows as the Codex account.
    inherited
        .filter(|path| !path.as_os_str().is_empty() && *path != tcodex_home)
        .filter(|path| {
            !matches!((path.canonicalize(), tcodex_home.canonicalize()), (Ok(a), Ok(b)) if a == b)
        })
        .map(Path::to_path_buf)
        .unwrap_or_else(|| home.join(".codex"))
}
async fn codex_probe(path: PathBuf, backend: &str, home: &Path) -> Option<BackendQuota> {
    let mut c = command(path);
    let mut child = c
        .env("CODEX_HOME", home)
        .arg("app-server")
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .spawn()
        .ok()?;
    let mut input = child.stdin.take()?;
    let mut lines = BufReader::new(child.stdout.take()?).lines();
    input.write_all(format!("{}\n",json!({"id":1,"method":"initialize","params":{"clientInfo":{"name":"kode","version":"1"}}})).as_bytes()).await.ok()?;
    rpc_read(&mut lines, 1).await?;
    input
        .write_all(
            b"{\"method\":\"initialized\"}\n{\"id\":2,\"method\":\"account/rateLimits/read\"}\n",
        )
        .await
        .ok()?;
    let result = rpc_read(&mut lines, 2).await;
    let _ = child.kill().await;
    let result = result?;
    if result["rateLimited"].as_bool() == Some(true) {
        let mut q = quota(backend, "rpc");
        q.status = "rate_limited".into();
        return Some(q);
    }
    codex_parse(backend, &result)
}
fn rollout_snapshot(backend: &str, event: &Value) -> Option<BackendQuota> {
    let limits = event.pointer("/payload/rate_limits")?;
    if !limits.is_object() {
        return None;
    }
    let normalized = |w: &Value| json!({"usedPercent":w["used_percent"],"windowDurationMins":w["window_minutes"],"resetsAt":w["resets_at"]});
    let mut q = codex_parse(
        backend,
        &json!({"rateLimits":{"planType":limits["plan_type"],"primary":normalized(&limits["primary"]),"secondary":normalized(&limits["secondary"]),"credits":limits["credits"]}}),
    )?;
    q.method = "rollout_cache".into();
    q.updated_at_ms = reset(&event["timestamp"])?;
    if now().saturating_sub(q.updated_at_ms) > 600000 {
        q.status = "stale".into();
    }
    Some(q)
}
fn rollout_cache(backend: &str, home: &Path) -> Option<BackendQuota> {
    use std::io::{Read, Seek, SeekFrom};
    fn visit(
        dir: &std::path::Path,
        depth: usize,
        files: &mut Vec<(std::time::SystemTime, PathBuf)>,
    ) {
        if depth > 8 || files.len() >= 50000 {
            return;
        }
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            if files.len() >= 50000 {
                break;
            }
            let Ok(t) = entry.file_type() else {
                continue;
            };
            if t.is_dir() {
                visit(&entry.path(), depth + 1, files);
            } else if t.is_file()
                && entry
                    .file_name()
                    .to_str()
                    .is_some_and(|n| n.starts_with("rollout-") && n.ends_with(".jsonl"))
            {
                if let Ok(m) = entry.metadata().and_then(|m| m.modified()) {
                    files.push((m, entry.path()));
                }
            }
        }
    }
    let mut files = vec![];
    visit(&home.join("sessions"), 0, &mut files);
    files.sort_unstable_by(|a, b| b.0.cmp(&a.0));
    for (_, path) in files.into_iter().take(12) {
        let Ok(mut file) = std::fs::File::open(path) else {
            continue;
        };
        let Ok(len) = file.metadata().map(|m| m.len()) else {
            continue;
        };
        if file
            .seek(SeekFrom::Start(len.saturating_sub(2 * 1024 * 1024)))
            .is_err()
        {
            continue;
        }
        let mut bytes = vec![];
        if file.take(2 * 1024 * 1024).read_to_end(&mut bytes).is_err() {
            continue;
        }
        for line in bytes.rsplit(|b| *b == b'\n') {
            if let Ok(v) = serde_json::from_slice::<Value>(line) {
                if let Some(q) = rollout_snapshot(backend, &v) {
                    return Some(q);
                }
            }
        }
    }
    None
}
fn agy_unavailable(message: &str) -> BackendQuota {
    let mut q = quota("antigravity", "cli");
    q.status = "unavailable".into();
    q.message = Some(message.into());
    q
}

fn agy_failure(stderr: &[u8]) -> BackendQuota {
    // Map known diagnostics to fixed messages so provider output (including
    // account identifiers or credentials) never reaches the quota endpoint.
    let diagnostic =
        String::from_utf8_lossy(&stderr[..stderr.len().min(4096)]).to_ascii_lowercase();
    let message = if diagnostic.contains("not currently available in your location") {
        "Antigravity is not currently available in your location."
    } else if diagnostic.contains("eligibility check failed")
        || diagnostic.contains("not eligible for antigravity")
    {
        "Antigravity account eligibility check failed."
    } else {
        "Antigravity CLI could not retrieve quota."
    };
    agy_unavailable(message)
}

#[cfg(unix)]
fn local_tz_abbr(epoch_secs: i64) -> Option<String> {
    let time: libc::time_t = epoch_secs.try_into().ok()?;
    let mut tm = std::mem::MaybeUninit::<libc::tm>::zeroed();
    // SAFETY: `localtime_r` writes into the caller-owned `tm` without thread-global state.
    if unsafe { libc::localtime_r(&time, tm.as_mut_ptr()) }.is_null() {
        return None;
    }
    let tm = unsafe { tm.assume_init() };
    let mut buf = [0u8; 64];
    // SAFETY: `buf` is writable for `buf.len()` bytes, format is NUL-terminated, and `tm` is initialized.
    let len = unsafe {
        libc::strftime(
            buf.as_mut_ptr().cast::<libc::c_char>(),
            buf.len(),
            b"%Z\0".as_ptr().cast::<libc::c_char>(),
            &tm,
        )
    };
    if len == 0 || len >= buf.len() {
        return None;
    }
    let abbr = std::str::from_utf8(&buf[..len]).ok()?.trim();
    (!abbr.is_empty()).then(|| abbr.to_owned())
}

#[cfg(windows)]
fn local_tz_abbr(epoch_secs: i64) -> Option<String> {
    extern "C" {
        fn strftime(
            buf: *mut libc::c_char,
            maxsize: libc::size_t,
            format: *const libc::c_char,
            timeptr: *const libc::tm,
        ) -> libc::size_t;
    }
    let time: libc::time_t = epoch_secs.try_into().ok()?;
    let mut tm = std::mem::MaybeUninit::<libc::tm>::zeroed();
    // SAFETY: `localtime_s` writes into the caller-owned `tm`.
    if unsafe { libc::localtime_s(tm.as_mut_ptr(), &time) } != 0 {
        return None;
    }
    let tm = unsafe { tm.assume_init() };
    let mut buf = [0u8; 128];
    // SAFETY: `buf` is writable for `buf.len()` bytes, format is NUL-terminated, and `tm` is initialized.
    let len = unsafe {
        strftime(
            buf.as_mut_ptr().cast::<libc::c_char>(),
            buf.len(),
            b"%Z\0".as_ptr().cast::<libc::c_char>(),
            &tm,
        )
    };
    if len == 0 || len >= buf.len() {
        return None;
    }
    let name = std::str::from_utf8(&buf[..len]).ok()?.trim();
    (!name.is_empty()).then(|| name.to_owned())
}

#[cfg(not(any(unix, windows)))]
fn local_tz_abbr(_epoch_secs: i64) -> Option<String> {
    None
}

fn local_tz_matches(tz: &str, epoch_secs: i64) -> bool {
    let Some(local) = local_tz_abbr(epoch_secs) else {
        return false;
    };
    if local.eq_ignore_ascii_case(tz) {
        return true;
    }
    if local.contains(' ') {
        let initials: String = local.chars().filter(|c| c.is_ascii_uppercase()).collect();
        if !initials.is_empty() && initials.eq_ignore_ascii_case(tz) {
            return true;
        }
    }
    false
}

fn agy_acp_reset_ms(suffix: &str, window_minutes: u64, now_ms: i64) -> Option<i64> {
    use chrono::TimeZone;
    let (_, after) = suffix.split_once("(resets ")?;
    let (raw, _) = after.split_once(')')?;
    let raw = raw.trim();
    if raw.is_empty() {
        return None;
    }
    let ts_ms = chrono::DateTime::parse_from_rfc3339(raw)
        .ok()
        .map(|dt| dt.timestamp_millis())
        .or_else(|| {
            [
                "%Y-%m-%d %H:%M:%S%.f%#z",
                "%Y-%m-%d %H:%M%#z",
                "%Y-%m-%dT%H:%M%#z",
            ]
            .into_iter()
            .find_map(|fmt| {
                chrono::DateTime::parse_from_str(raw, fmt)
                    .ok()
                    .map(|dt| dt.timestamp_millis())
            })
        })
        .or_else(|| {
            let (naive, remainder) = ["%Y-%m-%d %H:%M:%S%.f", "%Y-%m-%d %H:%M"]
                .into_iter()
                .find_map(|fmt| chrono::NaiveDateTime::parse_and_remainder(raw, fmt).ok())?;
            let tz = remainder.strip_prefix(char::is_whitespace)?.trim();
            if tz.is_empty() {
                return None;
            }
            match chrono::Local.from_local_datetime(&naive) {
                chrono::MappedLocalTime::Single(dt) => {
                    local_tz_matches(tz, dt.timestamp()).then(|| dt.timestamp_millis())
                }
                chrono::MappedLocalTime::Ambiguous(earliest, latest) => [earliest, latest]
                    .into_iter()
                    .find(|dt| local_tz_matches(tz, dt.timestamp()))
                    .map(|dt| dt.timestamp_millis()),
                chrono::MappedLocalTime::None => None,
            }
        })?;
    let min_ms = now_ms.saturating_sub(5 * 60_000);
    let max_ms = now_ms
        .saturating_add((window_minutes as i64).saturating_mul(60_000))
        .saturating_add(24 * 3_600_000);
    (min_ms..=max_ms).contains(&ts_ms).then_some(ts_ms)
}

fn agy_acp_parse(text: &str) -> Option<BackendQuota> {
    agy_acp_parse_at(text, now())
}

fn agy_acp_parse_at(text: &str, now_ms: i64) -> Option<BackendQuota> {
    let (_, section) = text.split_once("\n### Quota\n")?;
    let mut q = quota("antigravity", "acp");
    let mut group = None;
    for line in section.lines() {
        if line.starts_with("### ") {
            break;
        }
        let line = line.trim();
        if let Some(heading) = line.strip_prefix("- **").and_then(|s| s.strip_suffix("**")) {
            group = match heading {
                "Gemini Models" => Some(("gemini", heading)),
                "Claude and GPT models" => Some(("claude-gpt", heading)),
                _ => None,
            };
            continue;
        }
        let Some((group_id, group_label)) = group else {
            continue;
        };
        for (prefix, label, minutes) in [
            ("- Weekly Limit Remaining: ", "Weekly", 10080),
            ("- Five Hour Limit Remaining: ", "5h", 300),
        ] {
            let Some((percent, suffix)) = line.strip_prefix(prefix).and_then(|s| s.split_once('%'))
            else {
                continue;
            };
            let Ok(percent) = percent.parse::<f64>() else {
                continue;
            };
            let id = format!("{group_id}-{minutes}");
            if (0.0..=100.0).contains(&percent) && !q.windows.iter().any(|w| w.id == id) {
                q.windows.push(window(
                    id,
                    label.into(),
                    Some(group_label.into()),
                    100.0 - percent,
                    Some(minutes),
                    agy_acp_reset_ms(suffix, minutes, now_ms),
                ));
            }
        }
    }
    (!q.windows.is_empty()).then_some(q)
}

#[cfg(unix)]
struct AgyProcessGroup(Option<u32>);

#[cfg(unix)]
impl Drop for AgyProcessGroup {
    fn drop(&mut self) {
        if let Some(pid) = self.0 {
            // SAFETY: This PID leads the dedicated group created below.
            unsafe { libc::kill(-(pid as libc::pid_t), libc::SIGKILL) };
        }
    }
}

const AGY_OUTPUT_LIMIT: usize = 1024 * 1024;
const AGY_TOTAL_BUDGET: Duration = Duration::from_secs(11);
const AGY_CLI_BUDGET: Duration = Duration::from_millis(5000);

struct AgyChild {
    #[cfg(unix)]
    group: AgyProcessGroup,
    child: tokio::process::Child,
}

impl AgyChild {
    fn spawn(mut cmd: Command) -> std::io::Result<Self> {
        #[cfg(unix)]
        cmd.process_group(0);
        let child = cmd.env("AGY_CLI_DISABLE_AUTO_UPDATE", "true").spawn()?;
        Ok(Self {
            #[cfg(unix)]
            group: AgyProcessGroup(child.id()),
            child,
        })
    }

    async fn stop(mut self) {
        #[cfg(unix)]
        drop(self.group);
        // Windows currently uses Tokio's direct-child kill and wait. The
        // repository's taskkill call is not a managed process-tree helper.
        let _ = self.child.start_kill();
        let _ = self.child.wait().await;
    }
}

async fn agy_read_output(
    stream: impl tokio::io::AsyncRead + Unpin,
) -> std::io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    stream
        .take((AGY_OUTPUT_LIMIT + 1) as u64)
        .read_to_end(&mut bytes)
        .await?;
    if bytes.len() > AGY_OUTPUT_LIMIT {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "AGY output limit exceeded",
        ));
    }
    Ok(bytes)
}

async fn agy_acp_probe(path: PathBuf, deadline: tokio::time::Instant) -> Option<BackendQuota> {
    let path = if path.is_relative() {
        path.canonicalize().ok()?
    } else {
        path
    };
    let cwd = tempfile::tempdir().ok()?;
    let mut cmd = command(path);
    cmd.arg("acp")
        .current_dir(cwd.path())
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped());
    let mut process = AgyChild::spawn(cmd).ok()?;

    let result = tokio::time::timeout_at(deadline, async {
        let mut input = process.child.stdin.take()?;
        let stdout = process.child.stdout.take()?.take(AGY_OUTPUT_LIMIT as u64);
        let mut lines = BufReader::new(stdout).lines();
        for (id, method, params) in [
            (
                1,
                "initialize",
                json!({"protocolVersion":1,"clientCapabilities":{}}),
            ),
            (2, "session/new", json!({"cwd":cwd.path(),"mcpServers":[]})),
        ] {
            let request = json!({"jsonrpc":"2.0","id":id,"method":method,"params":params});
            input
                .write_all(format!("{request}\n").as_bytes())
                .await
                .ok()?;
            if id == 1 && rpc_read(&mut lines, id).await?["protocolVersion"].as_i64() != Some(1) {
                return None;
            }
        }
        let mut session_id = None;
        let mut commands_session = None;
        let mut sent = false;
        let mut report = String::new();
        while let Ok(Some(line)) = lines.next_line().await {
            let Ok(v) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            match v["id"].as_i64() {
                Some(2) => session_id = Some(string(&v["result"]["sessionId"])?),
                Some(3) if sent => {
                    return (v["result"]["stopReason"].as_str() == Some("end_turn"))
                        .then(|| agy_acp_parse(&report))
                        .flatten();
                }
                _ if v.get("id").is_some() && v.get("method").is_some() => return None,
                _ => {}
            }
            if v["method"] == "session/update" {
                let params = &v["params"];
                let update = &params["update"];
                match update["sessionUpdate"].as_str() {
                    Some("available_commands_update") if !sent => {
                        if update["availableCommands"]
                            .as_array()?
                            .iter()
                            .any(|command| {
                                command["name"] == "usage"
                                    && command["description"].as_str().is_some_and(|description| {
                                        description.to_ascii_lowercase().contains("quota")
                                    })
                            })
                        {
                            commands_session = string(&params["sessionId"]);
                        }
                    }
                    Some("agent_message_chunk")
                        if sent && params["sessionId"].as_str() == session_id.as_deref() =>
                    {
                        if let Some(text) = update["content"]["text"].as_str() {
                            report.push_str(text);
                        }
                    }
                    Some("tool_call") if sent => return None,
                    _ => {}
                }
            }
            if !sent && session_id.is_some() && session_id == commands_session {
                let request = json!({"jsonrpc":"2.0","id":3,"method":"session/prompt","params":{
                    "sessionId":session_id,"prompt":[{"type":"text","text":"/usage"}]
                }});
                input
                    .write_all(format!("{request}\n").as_bytes())
                    .await
                    .ok()?;
                sent = true;
            }
        }
        None
    })
    .await
    .ok()
    .flatten();

    process.stop().await;
    result
}

async fn agy_probe(path: PathBuf) -> BackendQuota {
    agy_probe_with_budget(path, AGY_TOTAL_BUDGET, AGY_CLI_BUDGET).await
}

async fn agy_probe_with_budget(path: PathBuf, total: Duration, cli: Duration) -> BackendQuota {
    let start = tokio::time::Instant::now();
    let deadline = start + total;
    let mut cmd = command(path.clone());
    cmd.args(["usage", "--json"])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());

    let failure = match AgyChild::spawn(cmd) {
        Ok(mut process) => {
            let stdout = process.child.stdout.take().expect("piped stdout");
            let stderr = process.child.stderr.take().expect("piped stderr");
            let result = tokio::time::timeout_at((start + cli).min(deadline), async {
                let (stdout, stderr) =
                    tokio::try_join!(agy_read_output(stdout), agy_read_output(stderr))?;
                let status = process.child.wait().await?;
                Ok::<_, std::io::Error>((status, stdout, stderr))
            })
            .await;
            process.stop().await;
            match result {
                Ok(Ok((status, stdout, stderr))) => {
                    if status.success() {
                        if let Some(q) = serde_json::from_slice(&stdout)
                            .ok()
                            .and_then(|v| agy_parse(&v))
                        {
                            return q;
                        }
                        if stderr.is_empty() {
                            agy_unavailable("Antigravity CLI returned no usable quota data.")
                        } else {
                            agy_failure(&stderr)
                        }
                    } else {
                        agy_failure(&stderr)
                    }
                }
                Ok(Err(err)) if err.kind() == std::io::ErrorKind::InvalidData => {
                    agy_unavailable("Antigravity CLI exceeded its output limit.")
                }
                Ok(Err(_)) => agy_unavailable("Could not read Antigravity CLI output."),
                Err(_) => agy_unavailable("Antigravity quota request timed out."),
            }
        }
        Err(err)
            if matches!(
                err.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::PermissionDenied
            ) =>
        {
            return agy_unavailable("Could not run the Antigravity CLI.")
        }
        Err(_) => agy_unavailable("Could not run the Antigravity CLI."),
    };
    if tokio::time::Instant::now() >= deadline {
        return failure;
    }
    agy_acp_probe(path, deadline).await.unwrap_or(failure)
}

fn copilot_probe_path(
    config: &Config,
    home: Option<&Path>,
    xdg_data_home: Option<&Path>,
    lookup: impl Fn(&str) -> Option<PathBuf>,
) -> Option<PathBuf> {
    // gh can report account quotas even without a local Copilot installation.
    let gh = lookup("gh")?;
    if backend_executable(config, "copilot", "copilot", lookup).is_some() {
        return Some(gh);
    }
    let data = xdg_data_home
        .filter(|p| p.is_absolute())
        .map(Path::to_path_buf)
        .or_else(|| home.map(|h| h.join(".local/share")))?;
    data.join("gh/extensions/gh-copilot").is_dir().then_some(gh)
}
fn copilot_parse(v: &Value) -> Option<BackendQuota> {
    let mut q = quota("copilot", "cli");
    q.plan = string(&v["copilot_plan"]);
    for (id, data) in v["quota_snapshots"].as_object().into_iter().flatten() {
        let limit = data["entitlement"].as_u64();
        if data["has_quota"].as_bool() == Some(false)
            || (limit == Some(0) && data["unlimited"].as_bool() != Some(true))
        {
            continue;
        }
        let Some(remaining) = data["percent_remaining"].as_f64() else {
            continue;
        };
        let mut w = window(
            id.clone(),
            id.replace('_', " "),
            None,
            100. - remaining,
            None,
            reset(data.get("reset_date").unwrap_or(&v["quota_reset_date"])),
        );
        w.limit = limit;
        w.used = data["used"].as_u64().or_else(|| {
            w.limit
                .zip(data["remaining"].as_u64())
                .map(|(l, r)| l.saturating_sub(r))
        });
        q.windows.push(w);
    }
    (!q.windows.is_empty()).then_some(q)
}
async fn copilot_probe(path: PathBuf) -> Option<BackendQuota> {
    let out = command(path)
        .args(["api", "copilot_internal/user"])
        .stderr(std::process::Stdio::piped())
        .stdin(std::process::Stdio::null())
        .output()
        .await
        .ok()?;
    if !out.status.success() {
        if String::from_utf8_lossy(&out.stderr).contains("HTTP 429") {
            let mut q = quota("copilot", "cli");
            q.status = "rate_limited".into();
            return Some(q);
        }
        return None;
    }
    copilot_parse(&serde_json::from_slice(&out.stdout).ok()?)
}
fn claude_parse(backend: &str, v: &Value) -> Option<BackendQuota> {
    let mut q = quota(backend, "oauth_api");
    for (id, label, minutes) in [
        ("five_hour", "5h Session", 300),
        ("seven_day", "Weekly", 10080),
        ("seven_day_opus", "Opus · Weekly", 10080),
        ("seven_day_sonnet", "Sonnet · Weekly", 10080),
    ] {
        let w = &v[id];
        if let Some(used) = w["utilization"].as_f64() {
            q.windows.push(window(
                id.into(),
                label.into(),
                None,
                used,
                Some(minutes),
                reset(&w["resets_at"]),
            ));
        }
    }
    let x = &v["extra_usage"];
    if x["is_enabled"].as_bool() == Some(true) {
        q.credits = Some(QuotaCredits {
            unlimited: false,
            balance: None,
            used: x["used_credits"].as_f64(),
            limit: x["monthly_limit"].as_f64(),
        });
    }
    (!q.windows.is_empty()).then_some(q)
}
fn gemini_parse(v: &Value) -> Option<BackendQuota> {
    let mut q = quota("gemini", "oauth_api");
    for b in v["buckets"].as_array().into_iter().flatten() {
        let Some(model) = string(&b["modelId"]) else {
            continue;
        };
        let at = reset(&b["resetTime"]);
        let Some(f) = b["remainingFraction"].as_f64().or_else(|| at.map(|_| 0.)) else {
            continue;
        };
        q.windows.push(window(
            format!("{model}-{}", q.windows.len()),
            model,
            None,
            100. - f.clamp(0., 1.) * 100.,
            None,
            at,
        ));
    }
    (!q.windows.is_empty()).then_some(q)
}
fn kimi_parse(v: &Value) -> Option<BackendQuota> {
    let mut q = quota("kimi", "oauth_api");
    for (id, w) in v
        .get("usage")
        .into_iter()
        .filter(|w| w.is_object())
        .chain(v["limits"].as_array().into_iter().flatten())
        .enumerate()
    {
        let data = w.get("detail").unwrap_or(w);
        let number = |key: &str| {
            data[key]
                .as_u64()
                .or_else(|| data[key].as_str()?.parse().ok())
        };
        let used = number("used");
        let remaining = number("remaining");
        let limit =
            number("limit").or_else(|| used.zip(remaining).map(|(u, r)| u.saturating_add(r)));
        let Some(percent) = used
            .zip(limit)
            .filter(|(_, l)| *l > 0)
            .map(|(u, l)| u as f64 / l as f64 * 100.)
        else {
            continue;
        };
        let mut win = window(
            format!("window-{id}"),
            string(&w["label"]).unwrap_or_else(|| "Usage".into()),
            None,
            percent,
            None,
            reset(&data["resetTime"]),
        );
        win.used = used;
        win.limit = limit;
        q.windows.push(win);
    }
    (!q.windows.is_empty()).then_some(q)
}
fn read_json(path: PathBuf) -> Option<Value> {
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}
async fn claude_credentials(dir: PathBuf, allow_keychain: bool) -> Option<Value> {
    let path = dir.join(".credentials.json");
    if path.exists() {
        return read_json(path);
    }
    #[cfg(target_os = "macos")]
    if allow_keychain {
        let result = tokio::time::timeout(
            Duration::from_secs(2),
            command(PathBuf::from("/usr/bin/security"))
                .args([
                    "find-generic-password",
                    "-s",
                    "Claude Code-credentials",
                    "-w",
                ])
                .stdin(std::process::Stdio::null())
                .output(),
        )
        .await
        .ok()?
        .ok()?;
        if result.status.success() {
            return serde_json::from_slice(&result.stdout).ok();
        }
    }
    let _ = allow_keychain;
    None
}
async fn oauth_probe(backend: &str, home: PathBuf) -> Option<BackendQuota> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(8))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .ok()?;
    let request = match backend {
        "claude" | "tclaude" => {
            let dir = if backend == "tclaude" {
                home.join(".tclaude")
            } else {
                std::env::var_os("CLAUDE_CONFIG_DIR")
                    .filter(|x| !x.is_empty())
                    .map(PathBuf::from)
                    .unwrap_or_else(|| home.join(".claude"))
            };
            let v = claude_credentials(
                dir,
                backend == "claude" && std::env::var_os("CLAUDE_CONFIG_DIR").is_none(),
            )
            .await?;
            client
                .get("https://api.anthropic.com/api/oauth/usage")
                .bearer_auth(v.pointer("/claudeAiOauth/accessToken")?.as_str()?)
                .header("anthropic-beta", "oauth-2025-04-20")
                .header("User-Agent", "claude-code/2.0.0")
        }
        "gemini" => {
            let v = read_json(home.join(".gemini/oauth_creds.json"))?;
            client
                .post("https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota")
                .bearer_auth(v["access_token"].as_str()?)
                .json(&json!({}))
        }
        "kimi" => client
            .get("https://api.kimi.com/coding/v1/usages")
            .bearer_auth(std::env::var("KIMI_API_KEY").ok()?),
        _ => return None,
    };
    let resp = request.send().await.ok()?;
    if resp.status().as_u16() == 429 {
        let mut q = quota(backend, "oauth_api");
        q.status = "rate_limited".into();
        return Some(q);
    }
    let v = resp.error_for_status().ok()?.json::<Value>().await.ok()?;
    match backend {
        "claude" | "tclaude" => claude_parse(backend, &v),
        "gemini" => gemini_parse(&v),
        "kimi" => kimi_parse(&v),
        _ => None,
    }
}
fn cursor_present(
    home: Option<&Path>,
    config_path: Option<&Path>,
    installed: bool,
    has_env: bool,
) -> bool {
    if installed || has_env || home.is_some_and(|dir| dir.join(".cursor").is_dir()) {
        return true;
    }
    // Config::load() merges the built-in cursor preset even on uninstalled hosts.
    // Only count an explicit entry; GUI auto-detection persists misses as disabled.
    config_path
        .and_then(|path| std::fs::read_to_string(path).ok())
        .and_then(|text| text.parse::<toml_edit::DocumentMut>().ok())
        .is_some_and(|doc| {
            doc.get("backends")
                .and_then(|b| b.get("cursor"))
                .and_then(toml_edit::Item::as_table_like)
                .is_some_and(|c| c.get("enabled").and_then(toml_edit::Item::as_bool) != Some(false))
        })
}

fn cursor_parse(usage: &Value, plan: &Value) -> Option<BackendQuota> {
    let mut q = quota("cursor", "oauth_api");
    let info = &plan["planInfo"];
    q.plan = string(&info["planName"]);
    let end = reset(&usage["billingCycleEnd"]).or_else(|| reset(&info["billingCycleEnd"]));
    let start = reset(&usage["billingCycleStart"]).or_else(|| reset(&info["billingCycleStart"]));
    let minutes = end
        .zip(start)
        .map(|(end, start)| end.saturating_sub(start) / 60_000)
        .filter(|&minutes| minutes > 0)
        .unwrap_or(43_200) as u64;

    // Protobuf JSON may encode integer amounts (cents) as strings.
    let number = |v: &Value| {
        v.as_f64()
            .or_else(|| v.as_str()?.parse::<f64>().ok())
            .filter(|n| n.is_finite())
    };
    let p = &usage["planUsage"];
    let included = number(&p["totalPercentUsed"]).or_else(|| {
        let limit = number(&p["limit"]).filter(|&n| n > 0.)?;
        Some(number(&p["includedSpend"])? / limit * 100.)
    });
    for (id, label, percent) in [
        ("included", "Included", included),
        ("auto", "Auto", number(&p["autoPercentUsed"])),
        ("api", "API", number(&p["apiPercentUsed"])),
    ] {
        if let Some(used) = percent.filter(|n| n.is_finite()) {
            q.windows.push(window(
                id.into(),
                label.into(),
                None,
                used,
                Some(minutes),
                end,
            ));
        }
    }
    let spend = &usage["spendLimitUsage"];
    if number(&spend["individualLimit"]).is_some_and(|n| n > 0.) {
        q.credits = number(&spend["individualRemaining"]).map(|remaining| QuotaCredits {
            unlimited: false,
            balance: Some(format!("${:.0}", remaining / 100.)),
            used: None,
            limit: None,
        });
    }
    (!q.windows.is_empty() || q.credits.is_some()).then_some(q)
}

async fn cursor_dashboard(request: reqwest::RequestBuilder) -> reqwest::Result<Value> {
    let response = request.send().await?.error_for_status()?;
    if !response.status().is_success() {
        return Ok(Value::Null);
    }
    response.json().await
}

async fn cursor_fetch(
    client: &reqwest::Client,
    origin: &str,
    credential: &cursor_auth::Credential,
) -> reqwest::Result<Option<BackendQuota>> {
    let Some(token) = cursor_auth::resolve_cursor_access_token(client, origin, credential).await?
    else {
        return Ok(None);
    };
    let request = |method: &str| {
        client
            .post(format!("{origin}/aiserver.v1.DashboardService/{method}"))
            .bearer_auth(&token)
            .header("Connect-Protocol-Version", "1")
            .json(&json!({}))
    };
    let usage = cursor_dashboard(request("GetCurrentPeriodUsage"));
    let plan = async {
        // Keep optional plan metadata from blocking usage; still honor server backoff.
        cursor_dashboard(request("GetPlanInfo").timeout(Duration::from_secs(2)))
            .await
            .or_else(|err| match err.status() {
                Some(reqwest::StatusCode::TOO_MANY_REQUESTS) => Err(err),
                _ => Ok(Value::Null),
            })
    };
    let (usage, plan) = tokio::try_join!(usage, plan)?;
    Ok(cursor_parse(&usage, &plan))
}

async fn cursor_probe(origin: &str, credential: cursor_auth::Credential) -> Option<BackendQuota> {
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .ok()?;
    match cursor_fetch(&client, origin, &credential).await {
        Ok(q) => q,
        Err(err) if err.status() == Some(reqwest::StatusCode::TOO_MANY_REQUESTS) => {
            let mut q = quota("cursor", "oauth_api");
            q.status = "rate_limited".into();
            Some(q)
        }
        Err(_) => None,
    }
}

fn rate_limited_snapshot(mut current: BackendQuota, previous: Option<&BackendQuota>) -> BackendQuota {
    if let Some(old) = previous {
        current.windows = old.windows.clone();
        current.credits = old.credits.clone();
    }
    current.message = Some("Rate limited; retry in 5 minutes".into());
    current
}

#[test]
fn cached_values_do_not_mask_a_new_rate_limit() {
    let previous = quota("gemini", "fixture");
    let mut limited = previous.clone();
    limited.status = "rate_limited".into();
    let snapshot = BackendQuotaSnapshot { fetched_at_ms: now(), backends: vec![rate_limited_snapshot(limited, Some(&previous))] };
    assert_eq!(crate::worker_inventory::quota_state(Some(&snapshot)).pressure, 1.0);
}

struct Cache {
    at: Instant,
    snapshot: BackendQuotaSnapshot,
    backoff: std::collections::HashMap<String, Instant>,
}
static CACHE: OnceLock<Mutex<Option<Cache>>> = OnceLock::new();
/// Snapshot mirror for high-frequency readers (worker inventory). `collect`
/// holds the cache mutex across provider probes, so readers must never wait
/// on it: this lock is only held for the final clone.
static SNAPSHOT: OnceLock<parking_lot::Mutex<Option<BackendQuotaSnapshot>>> = OnceLock::new();
static REFRESHING: AtomicBool = AtomicBool::new(false);

/// Last collected quota snapshot, without blocking or triggering a probe.
pub fn cached_snapshot() -> Option<BackendQuotaSnapshot> {
    SNAPSHOT
        .get_or_init(|| parking_lot::Mutex::new(None))
        .lock()
        .clone()
}

/// Refresh stale quota state outside the caller's latency path. At most one
/// background pass runs at a time; callers never await provider probes.
pub fn refresh_in_background() {
    let fresh = CACHE
        .get()
        .and_then(|mutex| mutex.try_lock().ok())
        .is_some_and(|cache| cache.as_ref().is_some_and(|c| c.at.elapsed() < Duration::from_secs(120) && c.backoff.values().all(|until| *until > Instant::now())));
    if fresh || REFRESHING.swap(true, Ordering::AcqRel) {
        return;
    }
    if tokio::runtime::Handle::try_current().is_err() {
        REFRESHING.store(false, Ordering::Release);
        return;
    }
    tokio::spawn(async {
        let _ = collect(false).await;
        REFRESHING.store(false, Ordering::Release);
    });
}

pub async fn collect(force: bool) -> BackendQuotaSnapshot {
    let mut cache = CACHE.get_or_init(|| Mutex::new(None)).lock().await;
    if let Some(c) = cache.as_ref() {
        if c.backoff.values().all(|until| *until > Instant::now()) && c.at.elapsed() < Duration::from_secs(if force { 15 } else { 120 }) {
            return c.snapshot.clone();
        }
    }
    let mut jobs = tokio::task::JoinSet::new();
    let mut backoff = cache
        .as_ref()
        .map(|c| c.backoff.clone())
        .unwrap_or_default();
    backoff.retain(|_, until| *until > Instant::now());
    if let Some(home) = dirs::home_dir() {
        for backend in ["claude", "tclaude", "gemini", "kimi"] {
            if backoff.contains_key(backend) {
                continue;
            }
            let home = home.clone();
            jobs.spawn(async move {
                (
                    backend,
                    tokio::time::timeout(Duration::from_secs(8), oauth_probe(backend, home))
                        .await
                        .ok()
                        .flatten(),
                )
            });
        }
    }
    if let Some(home) = dirs::home_dir() {
        let inherited = std::env::var_os("CODEX_HOME").map(PathBuf::from);
        for backend in ["codex", "tcodex"] {
            if backoff.contains_key(backend) {
                continue;
            }
            let quota_home = codex_quota_home(&home, backend, inherited.as_deref());
            let path = executable(backend).or_else(|| {
                if backend == "tcodex" && quota_home.is_dir() {
                    executable("codex")
                } else {
                    None
                }
            });
            jobs.spawn(async move {
                let live = match path {
                    Some(path) => tokio::time::timeout(
                        Duration::from_secs(7),
                        codex_probe(path, backend, &quota_home),
                    )
                    .await
                    .ok()
                    .flatten(),
                    None => None,
                };
                let result = if live.is_some() {
                    live
                } else {
                    tokio::time::timeout(
                        Duration::from_secs(1),
                        tokio::task::spawn_blocking(move || rollout_cache(backend, &quota_home)),
                    )
                    .await
                    .ok()
                    .and_then(Result::ok)
                    .flatten()
                };
                (backend, result)
            });
        }
    }
    if !backoff.contains_key("cursor")
        && cursor_present(
            dirs::home_dir().as_deref(),
             Config::path().as_deref(),
            executable("cursor-agent").is_some()
                || executable("cursor").is_some()
                || (cfg!(target_os = "macos") && Path::new("/Applications/Cursor.app").exists()),
            cursor_auth::env_credential().is_some(),
        )
    {
        jobs.spawn(async {
            let result = tokio::time::timeout(Duration::from_secs(6), async {
                let credential = cursor_auth::load_credentials().await?;
                cursor_probe(cursor_auth::ORIGIN, credential).await
            })
            .await
            .ok()
            .flatten();
            ("cursor", result)
        });
    }
    let config = Config::load();
    if let Some(path) = std::env::var_os("ANTIGRAVITY_CLI_PATH")
        .map(PathBuf::from)
        .filter(|p| p.is_file())
        .or_else(|| backend_executable(&config, "antigravity", "agy", executable))
    {
        jobs.spawn(async move { ("antigravity", Some(agy_probe(path).await)) });
    }
    let copilot_gh = copilot_probe_path(
        &config,
        dirs::home_dir().as_deref(),
        std::env::var_os("XDG_DATA_HOME").as_deref().map(Path::new),
        executable,
    );
    let mut backends: Vec<BackendQuota> = cache
        .as_ref()
        .into_iter()
        .flat_map(|c| c.snapshot.backends.iter())
        .filter(|q| backoff.contains_key(&q.backend))
        .filter(|q| q.backend != "copilot" || copilot_gh.is_some())
        .cloned()
        .collect();
    if let Some(path) = copilot_gh.filter(|_| !backoff.contains_key("copilot")) {
        jobs.spawn(async move {
            (
                "copilot",
                tokio::time::timeout(Duration::from_secs(6), copilot_probe(path))
                    .await
                    .ok()
                    .flatten(),
            )
        });
    }
    while let Some(Ok((key, result))) = jobs.join_next().await {
        if let Some(mut q) = result {
            if q.status == "rate_limited" {
                backoff.insert(key.into(), Instant::now() + Duration::from_secs(300));
                q = rate_limited_snapshot(q, cache.as_ref()
                    .and_then(|c| c.snapshot.backends.iter().find(|q| q.backend == key)));
            }
            backends.push(q);
        } else if let Some(mut q) = cache
            .as_ref()
            .and_then(|c| c.snapshot.backends.iter().find(|q| q.backend == key))
            .cloned()
        {
            q.status = "stale".into();
            q.message = Some("Refresh unavailable".into());
            backends.push(q);
        }
    }
    backends.sort_by(|a, b| a.backend.cmp(&b.backend));
    let snapshot = BackendQuotaSnapshot {
        fetched_at_ms: now(),
        backends,
    };
    *cache = Some(Cache {
        at: Instant::now(),
        snapshot: snapshot.clone(),
        backoff,
    });
    *SNAPSHOT.get_or_init(|| parking_lot::Mutex::new(None)).lock() = Some(snapshot.clone());
    snapshot
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cursor_skips_hosts_with_only_the_builtin_preset() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.toml");
        let present = || cursor_present(Some(dir.path()), Some(&path), false, false);
        assert!(!present());
        std::fs::write(&path, "[backends.other]\ncommand = 'other'").unwrap();
        assert!(!present());
        std::fs::write(
            &path,
            "[backends.cursor]\ncommand = 'cursor-agent'\nenabled = false",
        )
        .unwrap();
        assert!(!present());
        std::fs::write(&path, "[backends.cursor]\ncommand = 'custom'").unwrap();
        assert!(present());
        assert!(cursor_present(None, None, true, false));
        assert!(cursor_present(None, None, false, true));
        std::fs::create_dir(dir.path().join(".cursor")).unwrap();
        assert!(cursor_present(Some(dir.path()), None, false, false));
    }

    #[test]
    fn cursor_team_buckets_share_the_billing_cycle() {
        assert_eq!(reset(&json!("1798646795")), Some(1_798_646_795_000));
        let usage = json!({
            "billingCycleStart": "1795968395000",
            "billingCycleEnd": "1798646795000",
            "planUsage": {
                "totalPercentUsed": 42.5, "includedSpend": 1, "limit": 10,
                "autoPercentUsed": 0, "apiPercentUsed": 115
            },
            "spendLimitUsage": {"individualLimit": "8000", "individualRemaining": "4280"}
        });
        let plan = json!({"planInfo":{"planName":"Team","billingCycleEnd":"1800000000000"}});
        let q = cursor_parse(&usage, &plan).unwrap();
        assert_eq!(q.backend, "cursor");
        assert_eq!(q.source, "local");
        assert_eq!(q.method, "oauth_api");
        assert_eq!(q.plan.as_deref(), Some("Team"));
        assert_eq!(q.windows.len(), 3);
        for (w, expected) in q.windows.iter().zip([
            ("included", "Included", 42.5, 57.5),
            ("auto", "Auto", 0., 100.),
            ("api", "API", 115., 0.),
        ]) {
            assert_eq!((w.id.as_str(), w.label.as_str()), (expected.0, expected.1));
            assert_eq!(w.used_percent, expected.2);
            assert_eq!(w.remaining_percent, expected.3);
            assert_eq!(w.resets_at_ms, Some(1_798_646_795_000));
            assert_eq!(w.window_minutes, Some(44_640));
        }
        let credits = q.credits.unwrap();
        assert_eq!(credits.balance.as_deref(), Some("$43"));
        assert_eq!((credits.used, credits.limit), (None, None));
    }

    #[test]
    fn cursor_falls_back_to_spend_and_plan_end_without_fabricating_usage() {
        let usage = json!({"planUsage":{"includedSpend":"250","limit":"1000"}});
        let plan = json!({"planInfo":{"billingCycleEnd":"1798646795000"}});
        let q = cursor_parse(&usage, &plan).unwrap();
        assert_eq!(q.windows.len(), 1);
        assert_eq!(q.windows[0].remaining_percent, 75.);
        assert_eq!(q.windows[0].resets_at_ms, Some(1_798_646_795_000));
        assert_eq!(q.windows[0].window_minutes, Some(43_200));
        let zero = json!({"planUsage":{"includedSpend":1,"limit":0}});
        assert!(cursor_parse(&zero, &plan).is_none());
        let mut empty = json!({"planUsage":null,"spendLimitUsage":{"individualLimit":0,"individualRemaining":0}});
        assert!(cursor_parse(&empty, &plan).is_none());
        empty["spendLimitUsage"]["individualLimit"] = json!(100);
        let q = cursor_parse(&empty, &plan).unwrap();
        assert!(q.windows.is_empty());
        assert_eq!(q.credits.unwrap().balance.as_deref(), Some("$0"));
    }

    #[tokio::test]
    async fn cursor_probe_exchanges_key_and_handles_optional_plan_and_429() {
        use axum::{http::HeaderMap, http::StatusCode, routing::post, Json, Router};
        use cursor_auth::Credential;

        let app = Router::new()
            .route(
                "/auth/exchange_user_api_key",
                post(|headers: HeaderMap, Json(body): Json<Value>| async move {
                    assert_eq!(body, json!({}));
                    if headers["authorization"] == "Bearer limited-key" {
                        return Err(StatusCode::TOO_MANY_REQUESTS);
                    }
                    assert_eq!(headers["authorization"], "Bearer fixture-key");
                    Ok(Json(json!({"accessToken":"fixture-token"})))
                }),
            )
            .route(
                "/aiserver.v1.DashboardService/GetCurrentPeriodUsage",
                post(|headers: HeaderMap, Json(body): Json<Value>| async move {
                    assert_eq!(headers["connect-protocol-version"], "1");
                    assert_eq!(body, json!({}));
                    if headers["authorization"] == "Bearer limited" {
                        return Err(StatusCode::TOO_MANY_REQUESTS);
                    }
                    Ok(Json(json!({"planUsage":{"totalPercentUsed":42}})))
                }),
            )
            .route(
                "/aiserver.v1.DashboardService/GetPlanInfo",
                post(|headers: HeaderMap, Json(body): Json<Value>| async move {
                    assert_eq!(headers["connect-protocol-version"], "1");
                    assert_eq!(body, json!({}));
                    match headers["authorization"].to_str().unwrap() {
                        "Bearer fixture-token" => Ok(Json(json!({"planInfo":{"planName":"Pro"}}))),
                        "Bearer limited-plan" => Err(StatusCode::TOO_MANY_REQUESTS),
                        _ => Err(StatusCode::SERVICE_UNAVAILABLE),
                    }
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let key = Credential::ApiKey("fixture-key".into());
        let q = cursor_probe(&origin, key).await.unwrap();
        assert_eq!(q.plan.as_deref(), Some("Pro"));
        assert_eq!(q.windows[0].remaining_percent, 58.);
        let token = Credential::AccessToken("no-plan".into());
        let q = cursor_probe(&origin, token).await.unwrap();
        assert!(q.plan.is_none());
        assert_eq!(q.windows[0].remaining_percent, 58.);
        for credential in [
            Credential::AccessToken("limited".into()),
            Credential::AccessToken("limited-plan".into()),
            Credential::ApiKey("limited-key".into()),
        ] {
            let limited = cursor_probe(&origin, credential).await.unwrap();
            assert_eq!(limited.status, "rate_limited");
            assert!(limited.windows.is_empty());
        }
        server.abort();
    }

    #[test]
    fn codex_quota_does_not_inherit_the_tcodex_account() {
        let home = tempfile::tempdir().unwrap();
        let home = home.path();
        let tcodex = home.join(".tcodex");
        let custom = home.join("custom-codex");
        for inherited in [None, Some(Path::new("")), Some(tcodex.as_path())] {
            assert_eq!(codex_quota_home(home, "codex", inherited), home.join(".codex"));
        }
        assert_eq!(codex_quota_home(home, "codex", Some(&custom)), custom);
        assert_eq!(codex_quota_home(home, "tcodex", Some(&custom)), tcodex);

        #[cfg(unix)]
        {
            std::fs::create_dir(&tcodex).unwrap();
            let alias = home.join("tcodex-alias");
            std::os::unix::fs::symlink(&tcodex, &alias).unwrap();
            assert_eq!(codex_quota_home(home, "codex", Some(&alias)), home.join(".codex"));
        }
    }
    #[test]
    fn codex_bucket_dedup() {
        let p = json!({"planType":"pro","primary":{"usedPercent":80,"windowDurationMins":300,"resetsAt":1800000000}});
        let q = codex_parse(
            "codex",
            &json!({"rateLimits":p,"rateLimitsByLimitId":{"codex":p}}),
        )
        .unwrap();
        assert_eq!(q.windows.len(), 1);
        assert_eq!(q.windows[0].remaining_percent, 20.);
        assert_eq!(q.windows[0].resets_at_ms, Some(1800000000000));
    }
    #[test]
    fn codex_monthly_window_is_a_real_quota_reading() {
        let q = codex_parse(
            "codex",
            &json!({"rateLimits":{"planType":"free"},"rateLimitsByLimitId":{"codex":{"primary":{"usedPercent":1,"windowDurationMins":43200,"resetsAt":1799311751}}}}),
        )
        .unwrap();
        assert_eq!(q.windows.len(), 1);
        assert_eq!(q.windows[0].label, "Monthly");
        assert_eq!(q.windows[0].window_minutes, Some(43200));
        assert_eq!(q.windows[0].remaining_percent, 99.);
    }
    #[test]
    fn agy_acp_parses_account_windows_only() {
        use chrono::TimeZone;
        let naive = chrono::NaiveDate::from_ymd_opt(2027, 1, 5)
            .unwrap()
            .and_hms_opt(20, 8, 0)
            .unwrap();
        let expected = chrono::Local
            .from_local_datetime(&naive)
            .earliest()
            .unwrap();
        let tz = local_tz_abbr(expected.timestamp()).unwrap();
        let ref_now_ms = expected.timestamp_millis() - 5 * 86_400_000;
        let report = format!(
            "### Session\n- Context: 0 / 1048576 tokens (0%)\n\n### Quota\n- **Gemini Models**\n  - Weekly Limit Remaining: 82% (resets 2027-01-05 20:08 {tz})\n  - Five Hour Limit Remaining: 87%\n- **Claude and GPT models**\n  - Weekly Limit Remaining: 100%\n  - Five Hour Limit Remaining: 101%"
        );
        let q = agy_acp_parse_at(&report, ref_now_ms).unwrap();
        assert_eq!(q.method, "acp");
        assert_eq!(q.windows.len(), 3);
        assert_eq!(q.windows[0].remaining_percent, 82.0);
        assert_eq!(q.windows[0].window_minutes, Some(10080));
        assert_eq!(q.windows[0].resets_at_ms, Some(expected.timestamp_millis()));
        assert_eq!(q.windows[1].remaining_percent, 87.0);
        assert_eq!(q.windows[1].window_minutes, Some(300));
        assert_eq!(q.windows[1].resets_at_ms, None);
        assert_eq!(q.windows[2].group.as_deref(), Some("Claude and GPT models"));
        assert_eq!(q.windows[2].resets_at_ms, None);
        assert!(agy_acp_parse("### Session\n- Context: 0 / 1048576 tokens (0%)").is_none());
    }

    #[test]
    fn agy_acp_reset_parses_rfc3339_and_rejects_bad_tz_or_out_of_window() {
        use chrono::{TimeZone, Timelike};
        let naive = chrono::NaiveDate::from_ymd_opt(2027, 1, 5)
            .unwrap()
            .and_hms_opt(20, 8, 0)
            .unwrap();
        let expected = chrono::Local
            .from_local_datetime(&naive)
            .earliest()
            .unwrap();
        let tz = local_tz_abbr(expected.timestamp()).unwrap();
        let tz_lower = tz.to_ascii_lowercase();
        let ref_now_ms = expected.timestamp_millis() - 2 * 86_400_000;

        let rfc_plus8 = "2027-01-05T20:08:00+08:00";
        let rfc_plus8_ms = chrono::DateTime::parse_from_rfc3339(rfc_plus8)
            .unwrap()
            .timestamp_millis();
        let rfc_utc_5h_ms = ref_now_ms + 3 * 3_600_000;
        let rfc_utc_5h = chrono::Utc
            .timestamp_millis_opt(rfc_utc_5h_ms)
            .single()
            .unwrap()
            .to_rfc3339_opts(chrono::SecondsFormat::Secs, true);

        let report = format!(
            "### Session\n\n### Quota\n- **Gemini Models**\n  - Weekly Limit Remaining: 80% (resets 2027-01-05 20:08 {tz_lower})\n  - Five Hour Limit Remaining: 90% (resets {rfc_utc_5h})\n- **Claude and GPT models**\n  - Weekly Limit Remaining: 75% (resets {rfc_plus8})\n  - Five Hour Limit Remaining: 95%"
        );
        let q = agy_acp_parse_at(&report, ref_now_ms).unwrap();
        assert_eq!(q.windows.len(), 4);
        assert_eq!(q.windows[0].resets_at_ms, Some(expected.timestamp_millis()));
        assert_eq!(q.windows[1].resets_at_ms, Some(rfc_utc_5h_ms));
        assert_eq!(q.windows[2].resets_at_ms, Some(rfc_plus8_ms));
        assert_eq!(q.windows[3].resets_at_ms, None);

        let mismatched = if tz.eq_ignore_ascii_case("PST") {
            "JST"
        } else {
            "PST"
        };
        let bad_report = format!(
            "### Session\n\n### Quota\n- **Gemini Models**\n  - Weekly Limit Remaining: 82% (resets 2027-01-05 20:08 ZZZ)\n  - Five Hour Limit Remaining: 87% (resets 2027-01-05 20:08 {mismatched})\n- **Claude and GPT models**\n  - Weekly Limit Remaining: 60% (resets 2020-01-01 00:00 {tz})\n  - Five Hour Limit Remaining: 50% (resets 2027-01-05 20:08 {tz})"
        );
        // `expected` is 48h after `ref_now_ms`, which exceeds the 5h + 24h (29h) cap for a 5h window.
        let bad = agy_acp_parse_at(&bad_report, ref_now_ms).unwrap();
        assert_eq!(bad.windows.len(), 4);
        for (i, expected_pct) in [(0, 82.0), (1, 87.0), (2, 60.0), (3, 50.0)] {
            assert_eq!(bad.windows[i].remaining_percent, expected_pct);
            assert_eq!(bad.windows[i].resets_at_ms, None, "window {i}");
        }

        // Far-future weekly (> 7d + 24h), >5m stale past, bare timestamp without TZ, and malformed text all degrade to None.
        assert_eq!(
            agy_acp_reset_ms(
                &format!(" (resets 2027-01-20 20:08 {tz})"),
                10080,
                ref_now_ms
            ),
            None
        );
        assert_eq!(
            agy_acp_reset_ms(
                &format!(" (resets 2027-01-05 20:08 {tz})"),
                10080,
                expected.timestamp_millis() + 6 * 60_000
            ),
            None
        );
        assert_eq!(
            agy_acp_reset_ms(
                &format!(" (resets 2027-01-05 20:08 {tz})"),
                10080,
                expected.timestamp_millis() + 4 * 60_000
            ),
            Some(expected.timestamp_millis())
        );
        assert_eq!(
            agy_acp_reset_ms(" (resets 2027-01-05 20:08)", 10080, ref_now_ms),
            None
        );
        assert_eq!(
            agy_acp_reset_ms(" (resets invalid)", 10080, ref_now_ms),
            None
        );

        // Live `agy_acp_parse` (using real wall-clock `now()`) resolves a dynamic local reset time.
        let live_target = (chrono::Local::now() + chrono::TimeDelta::hours(2))
            .with_second(0)
            .unwrap()
            .with_nanosecond(0)
            .unwrap();
        let live_tz = local_tz_abbr(live_target.timestamp()).unwrap();
        let live_str = format!("{} {live_tz}", live_target.format("%Y-%m-%d %H:%M"));
        let live_report = format!(
            "### Session\n\n### Quota\n- **Gemini Models**\n  - Five Hour Limit Remaining: 64% (resets {live_str})"
        );
        let live_q = agy_acp_parse(&live_report).unwrap();
        assert_eq!(
            live_q.windows[0].resets_at_ms,
            Some(live_target.timestamp_millis())
        );
    }

    #[cfg(unix)]
    fn fake_agy(cli: &str, acp: &str) -> (tempfile::TempDir, PathBuf) {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("agy");
        let script = format!(
            "#!/bin/sh\ncase \"$1\" in\nusage) {cli} ;;\nacp) touch \"${{0%/*}}/acp-started\"; {acp} ;;\nesac\n"
        );
        std::fs::write(&path, script).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
        (dir, path)
    }

    #[cfg(unix)]
    const AGY_FAKE_REGION_ERROR: &str =
        "printf '%s\\n' 'not currently available in your location secret-token' >&2; exit 1";

    #[cfg(unix)]
    #[tokio::test]
    async fn agy_cli_success_skips_acp() {
        let (dir, path) = fake_agy(
            r#"printf '%s' '{"buckets":[{"remaining_fraction":0.5}]}'"#,
            "exit 1",
        );
        let quota = agy_probe(path).await;
        assert_eq!(quota.method, "cli");
        assert_eq!(quota.windows[0].remaining_percent, 50.0);
        assert!(!dir.path().join("acp-started").exists());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn agy_region_failure_falls_back_to_acp() {
        let (_dir, path) = fake_agy(
            AGY_FAKE_REGION_ERROR,
            r####"
read -r request || exit 1
printf '%s\n' '{"id":1,"result":{"protocolVersion":1}}'
read -r request || exit 1
printf '%s\n' '{"id":2,"result":{"sessionId":"test"}}' '{"method":"session/update","params":{"sessionId":"test","update":{"sessionUpdate":"available_commands_update","availableCommands":[{"name":"usage","description":"View account quota"}]}}}'
read -r request || exit 1
case "$request" in *'"/usage"'*) ;; *) exit 1 ;; esac
printf '%s\n' '{"method":"session/update","params":{"sessionId":"test","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"### Session\n\n### Quota\n- **Gemini Models**\n  - Weekly Limit Remaining: 82%\n  - Five Hour Limit Remaining: 87%\n- **Claude and GPT models**\n  - Weekly Limit Remaining: 100%\n  - Five Hour Limit Remaining: 100%"}}}}' '{"id":3,"result":{"stopReason":"end_turn"}}'
"####,
        );
        let quota = agy_probe(path).await;
        assert_eq!(quota.method, "acp");
        assert_eq!(quota.windows.len(), 4);
        assert_eq!(quota.windows[0].remaining_percent, 82.0);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn agy_slow_processes_share_one_deadline() {
        let (dir, path) = fake_agy("sleep 30", "sleep 30");
        let start = Instant::now();
        let quota =
            agy_probe_with_budget(path, Duration::from_secs(2), Duration::from_millis(1200))
                .await;
        assert_eq!(quota.status, "unavailable");
        assert!(dir.path().join("acp-started").exists());
        assert!(start.elapsed() >= Duration::from_secs(2));
        assert!(start.elapsed() < Duration::from_millis(2900));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn agy_cli_rejects_oversized_stdout_and_stderr() {
        for cli in ["exec yes", "exec yes >&2"] {
            let (dir, path) = fake_agy(cli, "exit 1");
            let quota = agy_probe(path).await;
            assert_eq!(quota.status, "unavailable");
            assert_eq!(
                quota.message.as_deref(),
                Some("Antigravity CLI exceeded its output limit.")
            );
            assert!(dir.path().join("acp-started").exists());
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn agy_acp_handshake_failure_preserves_only_safe_message() {
        let (dir, path) = fake_agy(
            AGY_FAKE_REGION_ERROR,
            r#"
read -r request || exit 1
printf '%s\n' '{"id":1,"error":{"code":-32603,"message":"secret-acp-token"}}'
"#,
        );
        let quota = agy_probe(path).await;
        assert!(dir.path().join("acp-started").exists());
        assert_eq!(quota.status, "unavailable");
        assert_eq!(
            quota.message.as_deref(),
            Some("Antigravity is not currently available in your location.")
        );
    }

    #[tokio::test]
    #[ignore = "requires a locally authenticated Antigravity CLI"]
    async fn agy_live_quota_probe() {
        let path = executable("agy").expect("agy installed");
        let q = agy_probe(path).await;
        assert_eq!(q.status, "ok", "{:?}", q.message);
        assert!(!q.windows.is_empty());
        eprintln!(
            "Antigravity quota method: {}; windows: {}",
            q.method,
            q.windows.len()
        );
    }

    #[test]
    fn agy_failure_preserves_region_reason_without_exposing_stderr() {
        let q = agy_failure(b"Error: Eligibility check failed: Your current account is not eligible for Antigravity, because it is not currently available in your location. token=secret");
        assert_eq!(q.backend, "antigravity");
        assert_eq!(q.status, "unavailable");
        assert!(q.windows.is_empty());
        assert_eq!(
            q.message.as_deref(),
            Some("Antigravity is not currently available in your location.")
        );
        assert_eq!(
            agy_failure(b"token=secret").message.as_deref(),
            Some("Antigravity CLI could not retrieve quota.")
        );
    }

    #[test]
    fn agy_exhausted_default() {
        let q=agy_parse(&json!({"command":{"data":{"groups":[{"name":"Gemini","buckets":[{"id":"a","remaining_fraction":0.5},{"id":"b","reset_time":"2026-12-06T00:00:00Z"},{}]}]}}})).unwrap();
        assert_eq!(q.windows.len(), 2);
        assert_eq!(q.windows[0].used_percent, 50.);
        assert_eq!(q.windows[1].used_percent, 100.);
    }
    #[test]
    fn agy_leaves_plan_unknown_for_usage_description() {
        // Trimmed from agy 1.5.28 usage output with a normalized quota value.
        let q = agy_parse(&json!({
            "command": {"data": {
                "description": concat!(
                    "Within each group, models share a weekly limit and a 5-hour limit. ",
                    "Quota is consumed proportionally to the cost of the tokens. Thus, limits ",
                    "will last longer with shorter tasks or using more cost-effective models. ",
                    "The 5-hour limit smooths out aggregate demand to fairly distribute global ",
                    "capacity across all users, while your weekly limit is tied directly to ",
                    "your individual tier."
                ),
                "groups": [{
                    "name": "Gemini Models",
                    "buckets": [{
                        "id": "gemini-weekly",
                        "name": "Weekly Limit Remaining",
                        "remaining_fraction": 0.75
                    }]
                }]
            }}
        }))
        .unwrap();
        assert_eq!(q.plan, None);
        assert_eq!(q.windows[0].remaining_percent, 75.);
    }
    #[test]
    fn agy_reads_explicit_plan_fields() {
        for field in ["plan", "tier", "plan_name", "subscription_tier"] {
            let q = agy_parse(&json!({
                "command": {"data": {
                    (field): "AI Ultra",
                    "buckets": [{"remaining_fraction": 1.0}]
                }}
            }))
            .unwrap();
            assert_eq!(q.plan.as_deref(), Some("AI Ultra"), "{field}");
        }
    }
    #[test]
    fn copilot_probe_requires_more_than_gh_and_leftover_config() {
        let home = tempfile::tempdir().unwrap();
        let home = home.path();
        std::fs::create_dir(home.join(".copilot")).unwrap();
        std::fs::write(home.join(".copilot/config.json"), "{}").unwrap();
        let gh_only = |name: &str| (name == "gh").then(|| home.join("gh"));
        let config = Config::default();
        assert_eq!(copilot_probe_path(&config, Some(home), None, gh_only), None);

        let xdg = home.join("xdg");
        for root in [xdg.clone(), home.join(".local/share")] {
            std::fs::create_dir_all(root.join("gh/extensions/gh-copilot")).unwrap();
            let data = (root == xdg).then_some(xdg.as_path());
            assert_eq!(
                copilot_probe_path(&config, Some(home), data, gh_only),
                Some(home.join("gh"))
            );
            assert_eq!(
                copilot_probe_path(&config, Some(home), data, |_| None),
                None
            );
        }
    }
    #[test]
    fn copilot_probe_uses_gh_for_default_and_custom_cli() {
        let mut config = Config::default();
        let probe = |config: &Config, installed: &[&str]| {
            copilot_probe_path(config, None, None, |name| {
                installed.contains(&name).then(|| PathBuf::from(name))
            })
        };
        let gh = Some(PathBuf::from("gh"));
        assert_eq!(probe(&config, &["gh", "copilot"]), gh);
        assert_eq!(probe(&config, &["copilot"]), None);
        config.backends.get_mut("copilot").unwrap().command = "my-copilot".into();
        assert_eq!(probe(&config, &["gh", "my-copilot"]), gh);
        assert_eq!(probe(&config, &["gh", "copilot"]), gh);

        let file = tempfile::NamedTempFile::new().unwrap();
        config.backends.get_mut("copilot").unwrap().command = file.path().to_str().unwrap().into();
        assert_eq!(probe(&config, &["gh"]), gh);
        file.close().unwrap();
        assert_eq!(probe(&config, &["gh"]), None);
    }
    #[test]
    fn copilot_skips_unavailable_quota_but_keeps_exhausted_and_unlimited_windows() {
        let mut response = json!({
            "copilot_plan": "free_limited_copilot",
            "quota_snapshots": {
                "premium_interactions": {
                    "has_quota": false, "entitlement": 0, "used": 0, "percent_remaining": 0
                },
                "disabled": {"has_quota": false, "entitlement": 10, "percent_remaining": 0},
                "empty": {"entitlement": 0, "percent_remaining": 0}
            }
        });
        assert!(copilot_parse(&response).is_none());
        response["quota_snapshots"]["chat"] =
            json!({"entitlement": 50, "remaining": 0, "percent_remaining": 0});
        response["quota_snapshots"]["completions"] =
            json!({"unlimited": true, "entitlement": 0, "percent_remaining": 100});
        let q = copilot_parse(&response).unwrap();
        assert_eq!(q.windows.len(), 2);
        let chat = q.windows.iter().find(|w| w.id == "chat").unwrap();
        assert_eq!(chat.remaining_percent, 0.);
        assert_eq!(chat.used, Some(50));
        assert!(q.windows.iter().any(|w| w.id == "completions"));
    }
    #[test]
    fn other_provider_shapes() {
        let q = claude_parse(
            "claude",
            &json!({"five_hour":{"utilization":77,"resets_at":"2026-12-06T00:00:00Z"}}),
        )
        .unwrap();
        assert_eq!(q.windows[0].remaining_percent, 23.);
        assert_eq!(
            gemini_parse(&json!({"buckets":[{"modelId":"gemini-test","remainingFraction":0.25}]}))
                .unwrap()
                .windows[0]
                .used_percent,
            75.
        );
        assert_eq!(copilot_parse(&json!({"quota_snapshots":{"premium_interactions":{"percent_remaining":50,"entitlement":100,"remaining":50}}})).unwrap().windows[0].used,Some(50));
        assert_eq!(
            kimi_parse(&json!({"limits":[{"detail":{"used":3,"remaining":1}}]}))
                .unwrap()
                .windows[0]
                .used_percent,
            75.
        );
    }
    #[test]
    fn rollout_is_stale_and_dated() {
        let q=rollout_snapshot("codex",&json!({"timestamp":"2020-01-01T00:00:00Z","payload":{"rate_limits":{"primary":{"used_percent":50,"window_minutes":300,"resets_at":1800000000}}}})).unwrap();
        assert_eq!(q.status, "stale");
        assert_eq!(q.method, "rollout_cache");
        assert_eq!(q.windows[0].remaining_percent, 50.);
    }
    #[tokio::test]
    #[ignore]
    async fn local_probe() {
        let s = collect(true).await;
        for q in s.backends {
            println!(
                "{}: plan={} {} windows",
                q.backend,
                q.plan.as_deref().unwrap_or("unknown"),
                q.windows.len()
            );
        }
    }
}
