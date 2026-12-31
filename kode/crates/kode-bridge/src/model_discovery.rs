//! Runtime model discovery for AI CLI backends.
//!
//! Keep protocol details here so the desktop GUI and the headless bridge expose
//! the same catalogue. Unknown/custom backends deliberately return an error;
//! callers should retain free-form model input as the compatibility fallback.

use kode_core::config::BackendConfig;
use kode_core::process::HideConsole;
use kode_core::session::jsonl_tail::Backend;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Arc, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::Mutex as AsyncMutex;
use tokio::time::{timeout, Duration};

const MODEL_CACHE_TTL_SECS: u64 = 24 * 60 * 60;

pub(crate) fn cli_command(program: &str) -> Command {
    let resolved = kode_core::pty::resolve_spawn_command(program);
    #[cfg(windows)]
    if matches!(
        std::path::Path::new(&resolved)
            .extension()
            .and_then(|extension| extension.to_str())
            .map(|extension| extension.to_ascii_lowercase())
            .as_deref(),
        Some("cmd" | "bat")
    ) {
        // Rust's CreateProcess path does not execute npm .cmd shims directly.
        let mut command = Command::new("cmd.exe").hide_console();
        command.args(["/D", "/S", "/C"]).arg(resolved);
        return command;
    }
    Command::new(resolved).hide_console()
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct DiscoveredModel {
    pub id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default)]
    pub is_default: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub reasoning_efforts: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_reasoning_effort: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ModelDiscoveryResult {
    pub backend: String,
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    pub custom_allowed: bool,
    pub models: Vec<DiscoveredModel>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
}

/// The catalogue row a terminal session launches for a model route.
#[derive(Clone, Debug, PartialEq)]
pub struct TerminalRoute {
    /// Id passed to the CLI. An effort-qualified row (`gemini-4-carbon-medium`)
    /// carries its reasoning effort inside the id and needs no effort flag.
    pub id: String,
    pub model: DiscoveredModel,
    pub effort_in_id: bool,
}

/// Effort values DSH uses to leave the effort to the model: the Claude ACP
/// bridge's `Default` row and CodeBuddy's `enabled` option. A terminal session
/// simply passes no effort flag.
pub fn is_model_default_effort(effort: &str) -> bool {
    matches!(effort, "default" | "enabled")
}

/// Reasoning levels some CLIs publish as separate model ids
/// (`gemini-4-carbon-medium`, `gpt-5.3-codex-high-fast`).
const EFFORT_QUALIFIERS: &[&str] = &[
    "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "extra-high",
];

fn is_effort_family(models: &[DiscoveredModel], model: &str) -> bool {
    models.iter().filter_map(|row| row.id.strip_prefix(&format!("{model}-"))).any(|rest| {
        EFFORT_QUALIFIERS.contains(&rest.strip_suffix("-fast").unwrap_or(rest))
    })
}

/// Resolve a model route the way DSH addresses models: a model id with an
/// optional reasoning effort. An exact catalogue row wins. Otherwise an
/// effort-qualified row (`{model}-{effort}`, optionally `-fast`) carries the
/// effort for CLIs that list every variant, and a family named by DSH with no
/// effort is launched by that base id so the CLI applies its own default.
pub fn resolve_terminal_route(
    models: &[DiscoveredModel],
    model: &str,
    effort: Option<&str>,
) -> Option<TerminalRoute> {
    let route = |model: DiscoveredModel, effort_in_id: bool| {
        Some(TerminalRoute { id: model.id.clone(), model, effort_in_id })
    };
    if let Some(row) = models.iter().find(|row| row.id == model) {
        return route(row.clone(), false);
    }
    match effort.filter(|effort| !is_model_default_effort(effort)) {
        Some(effort) => ["", "-fast"].into_iter().find_map(|suffix| {
            models.iter().find(|row| row.id == format!("{model}-{effort}{suffix}"))
                .cloned().and_then(|row| route(row, true))
        }),
        None => is_effort_family(models, model).then(|| route(DiscoveredModel {
            id: model.into(),
            label: model.into(),
            description: None,
            is_default: false,
            reasoning_efforts: Vec::new(),
            default_reasoning_effort: None,
        }, false)).flatten(),
    }
}

#[derive(Clone)]
struct ProcessCacheEntry {
    cached_at: u64,
    result: ModelDiscoveryResult,
}

#[derive(Serialize, Deserialize)]
struct DiskCacheEntry {
    cached_at: u64,
    result: ModelDiscoveryResult,
}

fn process_cache() -> &'static Mutex<HashMap<String, ProcessCacheEntry>> {
    static CACHE: OnceLock<Mutex<HashMap<String, ProcessCacheEntry>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn discovery_locks() -> &'static Mutex<HashMap<String, Arc<AsyncMutex<()>>>> {
    static LOCKS: OnceLock<Mutex<HashMap<String, Arc<AsyncMutex<()>>>>> = OnceLock::new();
    LOCKS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0)
}

fn cache_is_fresh(cached_at: u64) -> bool {
    now_secs().saturating_sub(cached_at) <= MODEL_CACHE_TTL_SECS
}

fn disk_cache_path(cache_key: &str) -> Option<PathBuf> {
    dirs::cache_dir().map(|root| {
        root.join("kode")
            .join("model-catalog")
            .join(format!("{cache_key}.json"))
    })
}

fn discovery_cache_key(backend: &str, config: &BackendConfig) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"kode-model-catalog-v1\0");
    hasher.update(backend.as_bytes());
    hasher.update(serde_json::to_vec(config).unwrap_or_default());
    let resolved = kode_core::pty::resolve_spawn_command(&config.command);
    if let Ok(metadata) = fs::metadata(&resolved) {
        hasher.update(metadata.len().to_le_bytes());
        if let Ok(modified) = metadata.modified() {
            if let Ok(duration) = modified.duration_since(UNIX_EPOCH) {
                hasher.update(duration.as_nanos().to_le_bytes());
            }
        }
    }
    format!("{:x}", hasher.finalize())
}

pub(crate) fn cached_models(backend: &str, config: &BackendConfig) -> Option<ModelDiscoveryResult> {
    cached_discovery(&discovery_cache_key(backend, config))
}

fn cached_discovery(cache_key: &str) -> Option<ModelDiscoveryResult> {
    if let Some(entry) = process_cache().lock().get(cache_key) {
        if cache_is_fresh(entry.cached_at) {
            return Some(entry.result.clone());
        }
    }
    let path = disk_cache_path(cache_key)?;
    let entry: DiskCacheEntry = serde_json::from_slice(&fs::read(path).ok()?).ok()?;
    if !cache_is_fresh(entry.cached_at) {
        return None;
    }
    process_cache().lock().insert(
        cache_key.to_string(),
        ProcessCacheEntry {
            cached_at: entry.cached_at,
            result: entry.result.clone(),
        },
    );
    Some(entry.result)
}

fn store_discovery(cache_key: &str, result: &ModelDiscoveryResult) {
    let cached_at = now_secs();
    process_cache().lock().insert(
        cache_key.to_string(),
        ProcessCacheEntry {
            cached_at,
            result: result.clone(),
        },
    );
    let Some(path) = disk_cache_path(cache_key) else {
        return;
    };
    let Some(parent) = path.parent() else {
        return;
    };
    if fs::create_dir_all(parent).is_err() {
        return;
    }
    let entry = DiskCacheEntry {
        cached_at,
        result: result.clone(),
    };
    if let Ok(bytes) = serde_json::to_vec(&entry) {
        let _ = fs::write(path, bytes);
    }
}

fn key_lock(cache_key: &str) -> Arc<AsyncMutex<()>> {
    discovery_locks()
        .lock()
        .entry(cache_key.to_string())
        .or_insert_with(|| Arc::new(AsyncMutex::new(())))
        .clone()
}

async fn write_line(child: &mut Child, value: Value) -> Result<(), String> {
    let stdin = child.stdin.as_mut().ok_or("backend stdin unavailable")?;
    stdin
        .write_all(value.to_string().as_bytes())
        .await
        .map_err(|e| e.to_string())?;
    stdin.write_all(b"\n").await.map_err(|e| e.to_string())?;
    stdin.flush().await.map_err(|e| e.to_string())
}

async fn read_json_for_id(
    lines: &mut tokio::io::Lines<BufReader<tokio::process::ChildStdout>>,
    id: i64,
) -> Result<Value, String> {
    timeout(Duration::from_secs(8), async {
        while let Some(line) = lines.next_line().await.map_err(|e| e.to_string())? {
            if let Ok(v) = serde_json::from_str::<Value>(&line) {
                if v.get("id").and_then(Value::as_i64) == Some(id) {
                    return v.get("result").cloned().ok_or_else(|| {
                        v.get("error")
                            .cloned()
                            .unwrap_or(Value::String("missing result".into()))
                            .to_string()
                    });
                }
            }
        }
        Err("backend exited before responding".into())
    })
    .await
    .map_err(|_| "backend request timed out".to_string())?
}

fn parse_codex_models(result: &Value) -> Vec<DiscoveredModel> {
    result
        .get("data")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|m| {
            let id = m
                .get("model")
                .or_else(|| m.get("id"))?
                .as_str()?
                .to_string();
            Some(DiscoveredModel {
                default_reasoning_effort: m["defaultReasoningEffort"].as_str().map(str::to_owned),
                reasoning_efforts: m["supportedReasoningEfforts"].as_array().into_iter().flatten()
                    .filter_map(|option| option["reasoningEffort"].as_str())
                    .map(str::to_owned).collect(),
                label: m
                    .get("displayName")
                    .and_then(Value::as_str)
                    .unwrap_or(&id)
                    .to_string(),
                description: m
                    .get("description")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                is_default: m.get("isDefault").and_then(Value::as_bool).unwrap_or(false),
                id,
            })
        })
        .collect()
}

async fn open_codex(
    command: &str, args: &[String], cwd: Option<&std::path::Path>,
) -> Result<(Child, tokio::io::Lines<BufReader<tokio::process::ChildStdout>>), String> {
    let mut cmd = cli_command(command);
    if let Some(directory) = cwd { cmd.current_dir(directory); }
    let mut child = cmd
        .args(args)
        .args(["app-server", "--stdio"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("cannot start {command}: {e}"))?;
    let stdout = child.stdout.take().ok_or("backend stdout unavailable")?;
    let mut lines = BufReader::new(stdout).lines();
    write_line(&mut child, json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"clientInfo":{"name":"kode","title":"Kode","version":env!("CARGO_PKG_VERSION")},"capabilities":{"experimentalApi":true}}})).await?;
    let _ = read_json_for_id(&mut lines, 1).await?;
    write_line(&mut child, json!({"jsonrpc":"2.0","method":"initialized"})).await?;
    Ok((child, lines))
}

pub(crate) async fn rename_codex(
    config: &BackendConfig, cwd: &std::path::Path, session_id: &str, title: &str,
) -> Result<(), String> {
    let (mut child, mut lines) = open_codex(&config.command, &config.args, Some(cwd)).await?;
    write_line(&mut child, json!({"id":2,"method":"thread/name/set","params":{"threadId":session_id,"name":title}})).await?;
    read_json_for_id(&mut lines, 2).await?;
    let _ = child.kill().await;
    Ok(())
}

async fn discover_codex(
    backend: &str,
    command: &str,
    args: &[String],
) -> Result<ModelDiscoveryResult, String> {
    let (mut child, mut lines) = open_codex(command, args, None).await?;
    let mut request_id = 2_i64;
    let mut cursor: Option<String> = None;
    let mut models = Vec::new();
    loop {
        let mut params = json!({"includeHidden":false,"limit":100});
        if let Some(value) = cursor.as_ref() {
            params["cursor"] = Value::String(value.clone());
        }
        write_line(
            &mut child,
            json!({"jsonrpc":"2.0","id":request_id,"method":"model/list","params":params}),
        )
        .await?;
        let result = read_json_for_id(&mut lines, request_id).await?;
        models.extend(parse_codex_models(&result));
        cursor = result
            .get("nextCursor")
            .and_then(Value::as_str)
            .map(str::to_string);
        if cursor.is_none() {
            break;
        }
        request_id += 1;
    }
    let _ = child.kill().await;
    if models.is_empty() {
        return Err("Codex returned no models".into());
    }
    Ok(ModelDiscoveryResult {
        backend: backend.into(),
        source: "codex-app-server".into(),
        version: None,
        custom_allowed: true,
        models,
        warning: None,
    })
}

fn parse_codebuddy_models(result: &Value) -> Vec<DiscoveredModel> {
    let payload = result
        .get("response")
        .and_then(|v| v.get("response"))
        .unwrap_or(result);
    payload
        .get("availableModels")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|m| {
            let id = m
                .get("modelId")
                .or_else(|| m.get("id"))?
                .as_str()?
                .to_string();
            // `rawModels` carries each model's own reasoning levels.
            let (reasoning_efforts, default_reasoning_effort) = payload["rawModels"].as_array()
                .and_then(|raw| raw.iter().find(|raw| raw["id"] == id))
                .map(codebuddy_efforts)
                .unwrap_or_default();
            Some(DiscoveredModel {
                reasoning_efforts,
                default_reasoning_effort,
                label: m
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or(&id)
                    .to_string(),
                description: m
                    .get("description")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                is_default: m.get("isDefault").and_then(Value::as_bool).unwrap_or(false),
                id,
            })
        })
        .collect()
}

fn codebuddy_efforts(raw: &Value) -> (Vec<String>, Option<String>) {
    let efforts: Vec<String> = raw["reasoning"]["supportedEfforts"].as_array().into_iter().flatten()
        .filter_map(|level| level.as_str()).map(str::trim)
        .filter(|level| !level.is_empty() && level.len() <= 32 && level.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'))
        .map(str::to_owned).collect();
    let default = raw["reasoning"]["defaultEffort"].as_str()
        .filter(|default| efforts.iter().any(|effort| effort == default))
        .map(str::to_owned);
    (efforts, default)
}

async fn discover_codebuddy(backend: &str, command: &str, args: &[String]) -> Result<ModelDiscoveryResult, String> {
    let mut child = cli_command(command)
        .args(args)
        .args([
            "--print",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--verbose",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("cannot start {command}: {e}"))?;
    let stdout = child.stdout.take().ok_or("backend stdout unavailable")?;
    let mut lines = BufReader::new(stdout).lines();
    write_line(&mut child, json!({"type":"control_request","request_id":"kode-models","request":{"subtype":"get_available_models"}})).await?;
    let response = timeout(Duration::from_secs(20), async {
        while let Some(line) = lines.next_line().await.map_err(|e| e.to_string())? {
            if let Ok(v) = serde_json::from_str::<Value>(&line) {
                let request_id = v
                    .get("request_id")
                    .or_else(|| v.get("response").and_then(|r| r.get("request_id")))
                    .and_then(Value::as_str);
                if request_id == Some("kode-models") {
                    return Ok::<Value, String>(v);
                }
            }
        }
        Err::<Value, String>("CodeBuddy exited before responding".into())
    })
    .await
    .map_err(|_| "model discovery timed out".to_string())??;
    let _ = child.kill().await;
    let models = parse_codebuddy_models(&response);
    if models.is_empty() {
        return Err("CodeBuddy returned no models".into());
    }
    Ok(ModelDiscoveryResult {
        backend: backend.into(),
        source: "codebuddy-control".into(),
        version: None,
        custom_allowed: true,
        models,
        warning: None,
    })
}

async fn discover_claude(backend: &str, command: &str, args: &[String]) -> Result<ModelDiscoveryResult, String> {
    let output = timeout(
        Duration::from_secs(5),
        cli_command(command)
            .arg("--help")
            .kill_on_drop(true)
            .output(),
    )
    .await
    .map_err(|_| "Claude capability check timed out".to_string())?
    .map_err(|e| e.to_string())?;
    let help = String::from_utf8_lossy(&output.stdout);
    if !help.contains("--model") {
        return Ok(ModelDiscoveryResult {
            backend: backend.into(),
            source: "claude-capability".into(),
            version: None,
            custom_allowed: false,
            models: vec![],
            warning: Some(
                "This Claude CLI does not advertise --model; backend default will be used.".into(),
            ),
        });
    }
    // The CLI's own catalogue is authoritative when it answers the SDK; the
    // aliases below stay the compatibility fallback for older builds.
    if let Ok(models) = claude_sdk_models(command, args).await {
        return Ok(ModelDiscoveryResult {
            backend: backend.into(),
            source: "claude-sdk-models".into(),
            version: None,
            custom_allowed: true,
            models,
            warning: None,
        });
    }
    let efforts: Vec<String> = help.lines()
        .find(|line| line.trim_start().starts_with("--effort "))
        .into_iter().flat_map(|line| line.split(|c: char| !c.is_ascii_alphanumeric()))
        .filter(|word| matches!(*word, "low" | "medium" | "high" | "xhigh" | "max"))
        .map(str::to_owned).collect();
    let models = ["default", "sonnet", "opus", "haiku"]
        .into_iter()
        .map(|id| DiscoveredModel {
            reasoning_efforts: efforts.clone(),
            default_reasoning_effort: None,
            id: id.into(),
            label: id.into(),
            description: None,
            is_default: id == "default",
        })
        .collect();
    Ok(ModelDiscoveryResult {
        backend: backend.into(),
        source: "claude-aliases".into(),
        version: None,
        custom_allowed: true,
        models,
        warning: Some("Claude exposes aliases rather than a model-list API.".into()),
    })
}

pub async fn discover_models(backend: &str, command: &str) -> Result<ModelDiscoveryResult, String> {
    discover_models_with_args(backend, backend, command, &[]).await
}

/// Probe the same command and Codex options used to launch this agent, including
/// provider/profile selection and an optional `env ... codex` wrapper.
pub async fn discover_models_with_config(
    backend: &str,
    config: &BackendConfig,
) -> Result<ModelDiscoveryResult, String> {
    discover_models_with_args(
        backend,
        config.protocol_key(backend),
        &config.command,
        &config.args,
    )
    .await
}

pub async fn discover_models_with_config_cached(
    backend: &str,
    config: &BackendConfig,
    force: bool,
) -> Result<ModelDiscoveryResult, String> {
    let cache_key = discovery_cache_key(backend, config);
    if !force {
        if let Some(result) = cached_discovery(&cache_key) {
            return Ok(result);
        }
    }
    let lock = key_lock(&cache_key);
    let _guard = lock.lock().await;
    if !force {
        if let Some(result) = cached_discovery(&cache_key) {
            return Ok(result);
        }
    }
    let result = discover_models_with_config(backend, config).await?;
    store_discovery(&cache_key, &result);
    Ok(result)
}

async fn discover_models_with_args(
    backend: &str,
    protocol: &str,
    command: &str,
    args: &[String],
) -> Result<ModelDiscoveryResult, String> {
    if matches!(
        protocol.to_ascii_lowercase().as_str(),
        "antigravity" | "agy"
    ) {
        return discover_antigravity(backend, command).await;
    }
    match Backend::from_backend_key(protocol) {
        Some(Backend::Codex | Backend::Tcodex) => discover_codex(backend, command, args).await,
        Some(Backend::Codebuddy) => discover_codebuddy(backend, command, args).await,
        Some(Backend::Claude) => discover_claude(backend, command, args).await,
        Some(Backend::Tclaude) => discover_tclaude(command).await,
        Some(Backend::Cursor) => discover_cursor(backend, command).await,
        _ => Err(format!("model discovery is not supported for {backend}")),
    }
}

/// Ask a Claude-family CLI for the models this account may run. The Agent SDK
/// `initialize` control request answers the rows DSH reads through its ACP
/// bridge, with each model's own effort levels. No prompt is sent.
async fn claude_sdk_models(command: &str, args: &[String]) -> Result<Vec<DiscoveredModel>, String> {
    let mut child = cli_command(command)
        .args(args)
        .args([
            "--print",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--verbose",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("cannot start {command}: {e}"))?;
    let stdout = child.stdout.take().ok_or("backend stdout unavailable")?;
    let mut lines = BufReader::new(stdout).lines();
    write_line(&mut child, json!({"type":"control_request","request_id":"kode-models","request":{"subtype":"initialize"}})).await?;
    let response = timeout(Duration::from_secs(20), async {
        while let Some(line) = lines.next_line().await.map_err(|e| e.to_string())? {
            if let Ok(v) = serde_json::from_str::<Value>(&line) {
                let request_id = v
                    .get("request_id")
                    .or_else(|| v.get("response").and_then(|r| r.get("request_id")))
                    .and_then(Value::as_str);
                if request_id == Some("kode-models") {
                    return Ok::<Value, String>(v["response"]["response"].clone());
                }
            }
        }
        Err::<Value, String>("Claude exited before reporting its models".to_string())
    })
    .await
    .map_err(|_| "Claude model discovery timed out".to_string())??;
    let _ = child.kill().await;
    parse_claude_models(&response["models"])
}

fn parse_claude_models(models: &Value) -> Result<Vec<DiscoveredModel>, String> {
    let rows = models.as_array().filter(|rows| !rows.is_empty())
        .ok_or("Claude did not report its available models")?;
    let default_model = rows.iter().find(|m| m["value"] == "default")
        .and_then(|m| m["resolvedModel"].as_str());
    let mut result = Vec::new();
    for m in rows {
        let Some(id) = m["value"].as_str().map(str::trim)
            .filter(|id| valid_model_id(id) && *id != "default") else { continue };
        // Mirror DSH's picker: a "Default" row plus the model's own levels.
        let levels: Vec<String> = m["supportedEffortLevels"].as_array().into_iter().flatten()
            .filter_map(|level| level.as_str()).map(str::trim)
            .filter(|level| !level.is_empty() && level.len() <= 32
                && level.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'))
            .map(str::to_owned).collect();
        let (reasoning_efforts, default_reasoning_effort) = if m["supportsEffort"] == true && !levels.is_empty() {
            (std::iter::once("default".to_owned()).chain(levels).collect(), Some("default".to_owned()))
        } else {
            (Vec::new(), None)
        };
        result.push(DiscoveredModel {
            id: id.into(),
            label: m["displayName"].as_str().map(str::trim).filter(|name| !name.is_empty())
                .unwrap_or(id).to_owned(),
            description: m["description"].as_str().map(str::trim).filter(|text| !text.is_empty())
                .map(str::to_owned),
            is_default: default_model == Some(id),
            reasoning_efforts,
            default_reasoning_effort,
        });
    }
    if result.is_empty() {
        return Err("Claude reported no usable models".into());
    }
    Ok(result)
}

fn valid_model_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 256
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.:/[]@".contains(&b))
}

async fn tclaude_validated_models(command: &str) -> Result<Vec<DiscoveredModel>, String> {
    // The wrapper validates model ids before forwarding --help, and reports
    // its account-specific catalogue. Upstream aliases (opus/sonnet) are not
    // accepted by this wrapper, so returning Claude's aliases is incorrect.
    let output = timeout(
        Duration::from_secs(10),
        cli_command(command)
            .args(["--model", "kode-model-discovery", "--", "--help"])
            .kill_on_drop(true)
            .output(),
    )
    .await
    .map_err(|_| "tclaude model discovery timed out".to_string())?
    .map_err(|e| e.to_string())?;
    let text = format!(
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    let models = parse_tclaude_models(&text);
    if models.is_empty() {
        return Err("tclaude did not report its available models; check its desktop login".into());
    }
    Ok(models)
}

async fn discover_tclaude(command: &str) -> Result<ModelDiscoveryResult, String> {
    // The wrapper's validation list stays authoritative for which ids the CLI
    // accepts (it also knows aliases such as `opusplan` that the SDK omits);
    // the SDK adds the effort levels DSH selects for the same account.
    let validated = tclaude_validated_models(command).await;
    let models = match (validated, claude_sdk_models(command, &[]).await) {
        (Ok(mut models), Ok(sdk)) => {
            for row in &mut models {
                if let Some(model) = sdk.iter().find(|model| model.id == row.id).cloned() {
                    row.label = model.label;
                    row.description = model.description;
                    row.is_default = model.is_default;
                    row.reasoning_efforts = model.reasoning_efforts;
                    row.default_reasoning_effort = model.default_reasoning_effort;
                }
            }
            models
        }
        (Ok(models), Err(_)) | (Err(_), Ok(models)) => models,
        (Err(error), Err(_)) => return Err(error),
    };
    Ok(ModelDiscoveryResult {
        backend: "tclaude".into(),
        source: "tclaude-model-validation".into(),
        version: None,
        custom_allowed: false,
        models,
        warning: None,
    })
}

fn parse_tclaude_models(text: &str) -> Vec<DiscoveredModel> {
    text.lines()
        .find_map(|line| line.strip_prefix("Available models: "))
        .unwrap_or("")
        .split(',')
        .map(str::trim)
        .filter(|id| {
            !id.is_empty()
                && id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-_.:/[]".contains(&b))
        })
        .map(|id| DiscoveredModel {
            reasoning_efforts: Vec::new(),
                default_reasoning_effort: None,
            id: id.into(),
            label: id.into(),
            description: None,
            is_default: false,
        })
        .collect()
}

fn parse_cursor_models(text: &str) -> Vec<DiscoveredModel> {
    text.lines()
        .filter_map(|line| {
            let line = line.trim();
            let (id, label) = if let Some((id, label)) = line.split_once(" - ") {
                (id.trim_start_matches("* "), label)
            } else {
                let row = line.strip_prefix("* ")?;
                let id = row.split_ascii_whitespace().next()?;
                (id, row)
            };
            if id.is_empty()
                || !id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-_.:/".contains(&b))
            {
                return None;
            }
            let is_default =
                label.ends_with(" (default)") || label.ends_with(" (current, default)");
            let label = [" (current, default)", " (default)", " (current)"]
                .iter()
                .find_map(|suffix| label.strip_suffix(suffix))
                .unwrap_or(label);
            Some(DiscoveredModel {
                reasoning_efforts: Vec::new(),
                default_reasoning_effort: None,
                id: id.into(),
                label: label.into(),
                description: None,
                is_default,
            })
        })
        .collect()
}

async fn discover_cursor(backend: &str, command: &str) -> Result<ModelDiscoveryResult, String> {
    let resolved = kode_core::pty::resolve_spawn_command(command);
    if command == "grok" && resolved == command {
        return Err("Grok Build 2.x executable not found".into());
    }
    let grok = kode_core::pty::is_grok_command(std::path::Path::new(&resolved));
    let mut cli = cli_command(&resolved);
    if grok {
        cli.arg("--no-auto-update");
        if let Some(home) = dirs::home_dir() {
            cli.envs(kode_core::pty::grok_launch_env(
                &home, None, std::env::var_os("GROK_AGENT_HOST_RUNTIME_DIR").as_deref(),
            ));
        }
    }
    let output = timeout(
        Duration::from_secs(20),
        cli
            .arg("--list-models")
            .env("NO_COLOR", "1")
            .env("FORCE_COLOR", "0")
            .kill_on_drop(true)
            .output(),
    )
    .await
    .map_err(|_| "Cursor model discovery timed out".to_string())?
    .map_err(|e| e.to_string())?;
    if !output.status.success() {
        return Err("Cursor could not load models; check its desktop login".into());
    }
    let output = String::from_utf8_lossy(&output.stdout);
    if grok && output.contains("You are not authenticated.") {
        return Err("Grok authentication required".into());
    }
    let models = parse_cursor_models(&output);
    if models.is_empty() {
        return Err("Cursor returned no models".into());
    }
    Ok(ModelDiscoveryResult {
        backend: backend.into(),
        source: "cursor-cli".into(),
        version: None,
        custom_allowed: true,
        models,
        warning: None,
    })
}

fn parse_antigravity_models(text: &str) -> Vec<DiscoveredModel> {
    text.lines()
        .filter_map(|line| {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                return None;
            }
            let (id, label) = match trimmed.split_once('\t') {
                Some((id, label)) => (id.trim(), label.trim()),
                None => (trimmed, trimmed),
            };
            if id.is_empty()
                || !id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-_.:/".contains(&b))
            {
                return None;
            }
            Some(DiscoveredModel {
                reasoning_efforts: Vec::new(),
                default_reasoning_effort: None,
                id: id.into(),
                label: if label.is_empty() {
                    id.into()
                } else {
                    label.into()
                },
                description: None,
                is_default: false,
            })
        })
        .collect()
}

async fn discover_antigravity(
    backend: &str,
    command: &str,
) -> Result<ModelDiscoveryResult, String> {
    let output = timeout(
        Duration::from_secs(20),
        cli_command(command)
            .arg("models")
            .env("NO_COLOR", "1")
            .env("FORCE_COLOR", "0")
            .kill_on_drop(true)
            .output(),
    )
    .await
    .map_err(|_| "Antigravity model discovery timed out".to_string())?
    .map_err(|e| e.to_string())?;
    if !output.status.success() {
        return Err("Antigravity could not load models; check its CLI login".into());
    }
    let models = parse_antigravity_models(&String::from_utf8_lossy(&output.stdout));
    if models.is_empty() {
        return Err("Antigravity returned no models".into());
    }
    Ok(ModelDiscoveryResult {
        backend: backend.into(),
        source: "antigravity-cli".into(),
        version: None,
        custom_allowed: true,
        models,
        warning: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn antigravity_models_parser_handles_tab_separated_output() {
        let sample = "\
gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)
claude-sonnet-4-6\tClaude Sonnet 4.6 (Thinking)
Fetching available models...
";
        let models = parse_antigravity_models(sample);
        assert_eq!(models.len(), 2);
        assert_eq!(models[0].id, "gemini-4-hydrogen-high");
        assert_eq!(models[0].label, "Gemini 4 Hydrogen (High)");
        assert_eq!(models[1].id, "claude-sonnet-4-6");
        assert_eq!(models[1].label, "Claude Sonnet 4.6 (Thinking)");
    }

    #[cfg(windows)]
    #[test]
    fn windows_npm_shims_run_through_cmd_exe() {
        let command = cli_command(r"C:\tools\tcodex.cmd");
        let program = command.as_std().get_program().to_string_lossy();
        assert_eq!(
            std::path::Path::new(program.as_ref())
                .file_name()
                .and_then(|name| name.to_str()),
            Some("cmd.exe")
        );
        let args: Vec<_> = command
            .as_std()
            .get_args()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect();
        assert_eq!(&args[..3], ["/D", "/S", "/C"]);
        assert_eq!(args[3], r"C:\tools\tcodex.cmd");
    }

    #[cfg(windows)]
    #[tokio::test]
    #[ignore = "requires an installed and authenticated tcodex CLI"]
    async fn windows_live_tcodex_discovery_returns_the_catalogue() {
        let result = discover_models("tcodex", "tcodex").await.unwrap();
        assert!(result.models.len() > 1);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn codex_agents_keep_their_profile_and_wrapper_environment() {
        // The fixture rejects missing/misordered launch options. No installed
        // CLI, login, global environment mutation, or model request is needed.
        let script = r#"
test "$1" = --profile && test "$2" = "$KODE_MODEL_FIXTURE" || exit 11
test "$3" = app-server && test "$4" = --stdio || exit 12
read -r initialize
printf '%s\n' '{"id":1,"result":{}}'
read -r initialized
read -r list
printf '{"id":2,"result":{"data":[{"id":"%s","isDefault":true}]}}\n' "$KODE_MODEL_FIXTURE"
"#;
        for (agent, profile) in [
            ("native-codex", "native"),
            ("gateway-codex", "gateway"),
            ("tcodex", "tencent"),
        ] {
            let mut config = kode_core::config::Config::default()
                .backend("codex")
                .unwrap()
                .clone();
            config.command = "/usr/bin/env".into();
            config.args = vec![
                format!("KODE_MODEL_FIXTURE={profile}"),
                "/bin/sh".into(),
                "-c".into(),
                script.into(),
                "fixture".into(),
                "--profile".into(),
                profile.into(),
            ];
            let result = discover_models_with_config(agent, &config).await.unwrap();
            assert_eq!(result.backend, agent);
            assert_eq!(result.source, "codex-app-server");
            assert_eq!(result.models[0].id, profile);
        }
    }

    #[tokio::test]
    #[cfg(not(windows))]
    async fn t_cli_model_discovery_routes_to_compatible_protocols() {
        // Capability probes use local fixtures, never an installed AI CLI.
        // tclaude requires its account catalogue, not upstream aliases.
        let claude = discover_models("tclaude", "/bin/echo").await.unwrap_err();
        assert!(claude.contains("did not report its available models"));
        let missing = std::env::temp_dir().join(format!("missing-tcodex-{}", uuid::Uuid::new_v4()));
        let codex = discover_models("tcodex", missing.to_str().unwrap())
            .await
            .unwrap_err();
        assert!(codex.starts_with("cannot start"));
        assert!(!codex.contains("not supported"));
    }

    #[test]
    fn cursor_catalogue_preserves_variants_and_default() {
        let models = parse_cursor_models("Available models\n\nauto - Auto (default)\ngrok-4.7-high-fast - Grok 4.7 High Fast (current)\nTip: use --model <id> to switch.");
        assert_eq!(models.len(), 2);
        assert!(models[0].is_default);
        assert_eq!(models[1].label, "Grok 4.7 High Fast");
    }

    #[test]
    fn tclaude_uses_full_account_model_ids() {
        let models = parse_tclaude_models("model invalid is not available.\nAvailable models: claude-sonnet-5-5[1m], claude-opus-5-5[1m], opusplan\n");
        assert_eq!(models.len(), 3);
        assert_eq!(models[0].id, "claude-sonnet-5-5[1m]");
    }

    #[test]
    fn parses_codex_model_list() {
        let models = parse_codex_models(
            &json!({"data":[{"id":"gpt-5.4","displayName":"GPT-5.4","description":"Fast","isDefault":true,"defaultReasoningEffort":"high","supportedReasoningEfforts":[{"reasoningEffort":"low"},{"reasoningEffort":"high"}]}]}),
        );
        assert_eq!(
            models,
            vec![DiscoveredModel {
                reasoning_efforts: vec!["low".into(), "high".into()],
                default_reasoning_effort: Some("high".into()),
                id: "gpt-5.4".into(),
                label: "GPT-5.4".into(),
                description: Some("Fast".into()),
                is_default: true
            }]
        );
    }

    #[test]
    fn parses_codebuddy_control_response() {
        let models = parse_codebuddy_models(
            &json!({"type":"control_response","response":{"subtype":"success","response":{"availableModels":[{"modelId":"x","name":"Model X"}]}}}),
        );
        assert_eq!(models[0].id, "x");
        assert_eq!(models[0].label, "Model X");
    }

    #[test]
    fn claude_sdk_models_carry_their_own_effort_levels() {
        let models = parse_claude_models(&json!([
            {"value":"default","displayName":"Default (recommended)","description":"Use the default model","resolvedModel":"claude-hy4[1m]","supportsEffort":true,"supportedEffortLevels":["high"]},
            {"value":"claude-hy4[1m]","displayName":"claude-hy4[1m]","description":"x0.00 credits","supportsEffort":true,"supportedEffortLevels":["high"]},
            {"value":"claude-glm-5.4[1m]","displayName":"claude-glm-5.4[1m]","description":"","supportsEffort":true,"supportedEffortLevels":["low","high","max"]},
            {"value":"claude-plain","displayName":"  ","supportsEffort":false},
            {"value":"bad model","displayName":"Dropped"},
        ])).unwrap();
        let ids: Vec<&str> = models.iter().map(|model| model.id.as_str()).collect();
        assert_eq!(ids, ["claude-hy4[1m]", "claude-glm-5.4[1m]", "claude-plain"]);
        assert!(models[0].is_default, "the model `default` resolves to is the account default");
        assert_eq!(models[0].reasoning_efforts, ["default", "high"]);
        assert_eq!(models[0].default_reasoning_effort.as_deref(), Some("default"));
        assert_eq!(models[1].reasoning_efforts, ["default", "low", "high", "max"]);
        assert_eq!(models[1].description.as_deref(), None);
        assert!(models[2].reasoning_efforts.is_empty());
        assert_eq!(models[2].label, "claude-plain");
        assert!(parse_claude_models(&json!(null)).is_err());
        assert!(parse_claude_models(&json!([])).is_err());
    }

    fn route_row(id: &str) -> DiscoveredModel {
        DiscoveredModel {
            id: id.into(), label: id.into(), description: None, is_default: false,
            reasoning_efforts: Vec::new(), default_reasoning_effort: None,
        }
    }

    #[test]
    fn terminal_routes_follow_dsh_model_ids() {
        let models: Vec<DiscoveredModel> = [
            "gemini-4-neon-high", "gemini-4-carbon-medium", "gemini-4-carbon-high", "gemini-4-carbon-low",
            "grok-4.7-low", "grok-4.7-low-fast", "grok-4.7-high", "grok-4.7-high-fast", "grok-4.7-xhigh-fast",
            "gpt-5.4", "opusplan",
        ].into_iter().map(route_row).collect();
        let route = |model: &str, effort: Option<&str>| resolve_terminal_route(&models, model, effort)
            .map(|route| (route.id, route.effort_in_id));
        // An exact row is launched exactly as listed.
        assert_eq!(route("gemini-4-carbon-medium", None), Some(("gemini-4-carbon-medium".into(), false)));
        assert_eq!(route("opusplan", Some("default")), Some(("opusplan".into(), false)));
        // A base id plus the effort selects that row, never the fast variant.
        assert_eq!(route("gemini-4-carbon", Some("medium")), Some(("gemini-4-carbon-medium".into(), true)));
        assert_eq!(route("grok-4.7", Some("high")), Some(("grok-4.7-high".into(), true)));
        assert_eq!(route("grok-4.7", Some("xhigh")), Some(("grok-4.7-xhigh-fast".into(), true)));
        // A bare base id, or DSH's "model default" value, launches the base id.
        for effort in [None, Some("default")] {
            assert_eq!(route("gemini-4-carbon", effort), Some(("gemini-4-carbon".into(), false)));
        }
        // An unlisted effort or an unknown family stays unadvertised.
        assert_eq!(route("gemini-4-carbon", Some("xhigh")), None);
        assert_eq!(route("claude-opus-5-5", None), None);
        // An ordinary id that merely shares a prefix is not an effort family.
        assert_eq!(route("gpt-5", None), None);
        assert_eq!(route("gemini-4", None), None);
    }

    #[test]
    fn codebuddy_models_read_their_reasoning_levels() {
        let models = parse_codebuddy_models(&json!({
            "response": {"subtype": "success", "response": {"availableModels": [
                {"modelId": "hy4std", "name": "Hy4"},
                {"modelId": "claude-sonnet-5", "name": "Claude-Sonnet-5"},
                {"modelId": "gpt-6-astra", "name": "GPT-6-Astra"}
            ], "rawModels": [
                {"id": "hy4std", "reasoning": {"defaultEffort": "high", "supportedEfforts": ["high"]}},
                {"id": "claude-sonnet-5", "reasoning": Value::Null, "supportsReasoning": true},
                {"id": "gpt-6-astra", "reasoning": {"defaultEffort": "low", "supportedEfforts": ["low", "medium", "high", "xhigh", "max"]}}
            ]}}
        }));
        assert_eq!(models[0].reasoning_efforts, ["high"]);
        assert_eq!(models[0].default_reasoning_effort.as_deref(), Some("high"));
        assert!(models[1].reasoning_efforts.is_empty());
        // A default outside the advertised levels is not reported as one.
        assert_eq!(models[2].default_reasoning_effort.as_deref(), Some("low"));
    }

    /// Exercise both the wrapper validation probe and SDK initialize request.
    fn tclaude_fixture(dir: &std::path::Path, sdk: bool) -> std::path::PathBuf {
        if sdk {
            std::fs::write(dir.join("sdk.jsonl"), r#"{"type":"system","subtype":"init"}
{"type":"control_response","response":{"subtype":"success","request_id":"kode-models","response":{"commands":[],"models":[{"value":"default","displayName":"Default (recommended)","description":"Use the default model","resolvedModel":"claude-a[1m]","supportsEffort":true,"supportedEffortLevels":["high"]},{"value":"claude-a[1m]","displayName":"claude-a[1m]","description":"x0.00 credits","supportsEffort":true,"supportedEffortLevels":["high"]},{"value":"claude-b[1m]","displayName":"claude-b[1m]","supportsEffort":true,"supportedEffortLevels":["low","high","max"]},{"value":"sdk-only[1m]","displayName":"sdk-only[1m]","supportsEffort":true,"supportedEffortLevels":["max"]}]}}}
"#).unwrap();
        }
        let (name, script) = if cfg!(windows) {
            ("tclaude-fixture.cmd", r#"@echo off
if "%~1"=="--print" goto sdk
if not "%~1"=="--model" exit /b 2
if not "%~2"=="kode-model-discovery" exit /b 2
echo Available models: claude-a[1m], claude-b[1m], opusplan
exit /b 1
:sdk
set /p request=
if not exist "%~dp0sdk.jsonl" exit /b 3
type "%~dp0sdk.jsonl"
"#)
        } else {
            ("tclaude-fixture", r#"#!/bin/sh
if [ "$1" = --model ] && [ "$2" = kode-model-discovery ]; then
  echo 'Available models: claude-a[1m], claude-b[1m], opusplan'
  exit 1
fi
[ "$1" = --print ] || exit 2
read -r request
response="$(dirname "$0")/sdk.jsonl"
[ -f "$response" ] || exit 3
cat "$response"
"#)
        };
        let cli = dir.join(name);
        std::fs::write(&cli, script).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        cli
    }

    #[tokio::test]
    async fn tclaude_adds_sdk_effort_levels_to_the_ids_its_wrapper_accepts() {
        let dir = tempfile::tempdir().unwrap();
        let cli = tclaude_fixture(dir.path(), true).to_str().unwrap().to_owned();
        let result = discover_models("tclaude", &cli).await.unwrap();
        assert_eq!(result.source, "tclaude-model-validation");
        assert!(!result.custom_allowed, "the wrapper still decides which ids exist");
        let ids: Vec<&str> = result.models.iter().map(|model| model.id.as_str()).collect();
        // The wrapper's list stays authoritative: the SDK-only row is not offered.
        assert_eq!(ids, ["claude-a[1m]", "claude-b[1m]", "opusplan"]);
        assert!(result.models[0].is_default);
        assert_eq!(result.models[0].label, "claude-a[1m]");
        assert_eq!(result.models[0].reasoning_efforts, ["default", "high"]);
        assert_eq!(result.models[0].default_reasoning_effort.as_deref(), Some("default"));
        assert_eq!(result.models[1].reasoning_efforts, ["default", "low", "high", "max"]);
        // An id the SDK does not know keeps no effort levels.
        assert!(result.models[2].reasoning_efforts.is_empty());
        assert_eq!(result.models[2].label, "opusplan");
    }

    #[tokio::test]
    async fn tclaude_without_an_sdk_catalogue_keeps_its_validated_ids() {
        let dir = tempfile::tempdir().unwrap();
        let cli = tclaude_fixture(dir.path(), false).to_str().unwrap().to_owned();
        let result = discover_models("tclaude", &cli).await.unwrap();
        let ids: Vec<&str> = result.models.iter().map(|model| model.id.as_str()).collect();
        assert_eq!(ids, ["claude-a[1m]", "claude-b[1m]", "opusplan"]);
        assert!(result.models.iter().all(|model| model.reasoning_efforts.is_empty() && !model.is_default));
    }

    /// Prints what this machine's installed CLIs really advertise. Opt-in:
    /// it launches the signed-in CLIs (no prompt is sent), so CI never runs it.
    #[cfg(unix)]
    #[tokio::test]
    #[ignore = "requires installed and signed-in CLIs"]
    async fn live_terminal_model_catalogues() {
        let mut found = 0;
        for backend in ["tclaude", "codebuddy", "codex", "tcodex"] {
            let Ok(result) = discover_models(backend, backend).await else { continue };
            found += 1;
            eprintln!("{backend}: source={} custom_allowed={} models={}", result.source, result.custom_allowed, result.models.len());
            for model in &result.models {
                eprintln!("  {} | {} | default={} | efforts={:?} | default_effort={:?}", model.id, model.label,
                    model.is_default, model.reasoning_efforts, model.default_reasoning_effort);
            }
        }
        assert!(found > 0, "no Claude-family or Codex CLI answered");
    }

    #[test]
    fn model_cache_key_tracks_backend_configuration() {
        let mut config = kode_core::config::Config::default()
            .backend("codex")
            .unwrap()
            .clone();
        let first = discovery_cache_key("tcodex", &config);
        config.args.push("--profile".into());
        config.args.push("work".into());
        let second = discovery_cache_key("tcodex", &config);
        assert_ne!(first, second);
    }

    #[cfg(windows)]
    #[tokio::test]
    #[ignore = "requires an installed and authenticated tcodex CLI"]
    async fn live_tcodex_model_cache_reuses_the_catalogue() {
        let config = kode_core::config::Config::default()
            .backend("tcodex")
            .unwrap()
            .clone();
        let started = std::time::Instant::now();
        let first = discover_models_with_config_cached("tcodex", &config, true)
            .await
            .unwrap();
        let cold = started.elapsed();
        let started = std::time::Instant::now();
        let warm = discover_models_with_config_cached("tcodex", &config, false)
            .await
            .unwrap();
        eprintln!(
            "tcodex model catalogue: cold={:?} warm={:?} models={}",
            cold,
            started.elapsed(),
            warm.models.len()
        );
        assert_eq!(first.models, warm.models);
        assert!(started.elapsed() < std::time::Duration::from_secs(1));
    }
}
