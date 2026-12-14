//! Read-only subscription quota probes. Never expose raw provider responses.
use kode_core::config::Config;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    sync::OnceLock,
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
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
#[derive(Deserialize)]
pub struct QuotaQuery {
    pub force: Option<u8>,
}
fn now() -> i64 {
    chrono::Utc::now().timestamp_millis()
}
fn reset(v: &Value) -> Option<i64> {
    if let Some(n) = v.as_i64() {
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
    lines: &mut tokio::io::Lines<BufReader<tokio::process::ChildStdout>>,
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
async fn agy_probe(path: PathBuf) -> Option<BackendQuota> {
    let out = command(path)
        .args(["usage", "--json"])
        .env("AGY_CLI_DISABLE_AUTO_UPDATE", "true")
        .stdin(std::process::Stdio::null())
        .output()
        .await
        .ok()?;
    if !out.status.success() {
        return None;
    }
    agy_parse(&serde_json::from_slice(&out.stdout).ok()?)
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
struct Cache {
    at: Instant,
    snapshot: BackendQuotaSnapshot,
    backoff: std::collections::HashMap<String, Instant>,
}
static CACHE: OnceLock<Mutex<Option<Cache>>> = OnceLock::new();
pub async fn collect(force: bool) -> BackendQuotaSnapshot {
    let mut cache = CACHE.get_or_init(|| Mutex::new(None)).lock().await;
    if let Some(c) = cache.as_ref() {
        if c.at.elapsed() < Duration::from_secs(if force { 15 } else { 120 }) {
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
    let config = Config::load();
    if let Some(path) = std::env::var_os("ANTIGRAVITY_CLI_PATH")
        .map(PathBuf::from)
        .filter(|p| p.is_file())
        .or_else(|| backend_executable(&config, "antigravity", "agy", executable))
    {
        jobs.spawn(async move {
            (
                "antigravity",
                tokio::time::timeout(Duration::from_secs(8), agy_probe(path))
                    .await
                    .ok()
                    .flatten(),
            )
        });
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
                if let Some(old) = cache
                    .as_ref()
                    .and_then(|c| c.snapshot.backends.iter().find(|q| q.backend == key))
                {
                    q = old.clone();
                    q.status = "stale".into();
                }
                q.message = Some("Rate limited; retry in 5 minutes".into());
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
    snapshot
}
#[cfg(test)]
mod tests {
    use super::*;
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
