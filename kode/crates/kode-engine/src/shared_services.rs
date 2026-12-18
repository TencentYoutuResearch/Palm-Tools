//! Owner-requested MCP setup for GUI CLIs. The managed launcher is inactive
//! outside Kode and obtains only its own session credential at runtime.
use kode_core::config::{BackendConfig, McpSetupSpec};

use crate::host::State;
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
};

#[derive(Serialize)]
pub struct Outcome {
    backend: String,
    success: bool,
    error: Option<String>,
}
fn root() -> Result<PathBuf, String> {
    if let Some(path) = std::env::var_os("KODE_WORKBENCH_CONNECTION") {
        return PathBuf::from(path)
            .parent()
            .map(Path::to_path_buf)
            .ok_or_else(|| "Invalid workbench connection path".into());
    }
    Ok(dirs::config_dir()
        .ok_or("Configuration directory unavailable")?
        .join("kode"))
}
fn quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}
async fn launcher() -> Result<PathBuf, String> {
    let root = root()?;
    tokio::fs::create_dir_all(&root)
        .await
        .map_err(|e| e.to_string())?;
    #[cfg(windows)]
    {
        let path = root.join("shared-session-mcp.exe");
        let source = std::env::current_exe().map_err(|e| e.to_string())?;
        let tmp = tempfile::NamedTempFile::new_in(&root).map_err(|e| e.to_string())?;
        std::fs::copy(source, tmp.path()).map_err(|e| e.to_string())?;
        tmp.persist(&path).map_err(|e| e.to_string())?;
        Ok(path)
    }
    #[cfg(not(windows))]
    {
        let path = root.join("shared-session-mcp");
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let body = format!(
            "#!/bin/sh\nexec {} --kode-session-mcp \"$@\"\n",
            quote(&exe.to_string_lossy())
        );
        tokio::fs::write(&path, body)
            .await
            .map_err(|e| e.to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            tokio::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700))
                .await
                .map_err(|e| e.to_string())?;
        }
        Ok(path)
    }
}
fn launcher_args() -> Vec<&'static str> {
    if cfg!(windows) {
        vec!["--kode-session-mcp"]
    } else {
        vec![]
    }
}

const NAME: &str = "kode-shared-services";
const SESSION_ENV: &[&str] = &[
    "KODE_HOST",
    "KODE_SESSION_ID",
    "KODE_BACKEND_KEY",
    "KODE_GUI_PROCESS_ID",
    "KODE_MEMORY_ROOT",
    "KODE_MEMORY_CWD",
    "KODE_MEMORY_SESSION",
    "KODE_MEMORY_ENABLED",
];

// Older Windows releases registered the versioned GUI/CLI executable.
// Require both a known binary and the exact, single session switch.
fn legacy_windows(command: Option<&str>, args: &[&str]) -> bool {
    cfg!(windows)
        && args == ["--kode-session-mcp"]
        && command.is_some_and(|cmd| {
            Path::new(cmd)
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| {
                    ["kode.exe", "kode-gui.exe", "kode-engine.exe"]
                        .iter()
                        .any(|n| name.eq_ignore_ascii_case(n))
                })
        })
}

/// Codex drops unlisted environment variables from spawned MCP servers.
/// Upgrade both newly registered and existing managed entries in place.
fn ensure_codex_session_env(path: &Path, launcher: &Path) -> Result<(), String> {
    use toml_edit::{value, Array, DocumentMut};
    let original = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(e.to_string()),
    };
    let mut doc = original.parse::<DocumentMut>().map_err(|e| e.to_string())?;
    let servers = doc
        .entry("mcp_servers")
        .or_insert_with(toml_edit::table)
        .as_table_mut()
        .ok_or("Invalid MCP table")?;
    if !servers.contains_key(NAME) {
        let mut entry = toml_edit::Table::new();
        entry.insert(
            "command",
            value(launcher.to_str().ok_or("Invalid launcher path")?),
        );
        entry.insert(
            "args",
            value(launcher_args().into_iter().collect::<Array>()),
        );
        servers.insert(NAME, toml_edit::Item::Table(entry));
    }
    let server = servers[NAME]
        .as_table_mut()
        .ok_or("Invalid shared MCP entry")?;
    if server.get("command").and_then(|c| c.as_str()) != launcher.to_str() {
        let args = server
            .get("args")
            .and_then(|item| item.as_array())
            .map(|a| {
                a.iter()
                    .map(|v| v.as_str().unwrap_or_default())
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        if !legacy_windows(server.get("command").and_then(|v| v.as_str()), &args) {
            return Err("Refusing to change an unmanaged MCP entry".into());
        }
        server.insert(
            "command",
            value(launcher.to_str().ok_or("Invalid launcher path")?),
        );
    }
    crate::memory_mcp::apply_memory_policy(server)?;
    let env = server
        .entry("env_vars")
        .or_insert_with(|| value(Array::new()))
        .as_array_mut()
        .ok_or("MCP env_vars must be an array")?;
    for &key in SESSION_ENV {
        if !env.iter().any(|v| v.as_str() == Some(key)) {
            env.push(key);
        }
    }
    let updated = doc.to_string();
    if updated == original {
        return Ok(());
    }
    use std::io::Write;
    let parent = path.parent().ok_or("Codex config has no directory")?;
    let mut tmp = tempfile::NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
    tmp.write_all(updated.as_bytes())
        .map_err(|e| e.to_string())?;
    if let Ok(meta) = std::fs::metadata(path) {
        tmp.as_file()
            .set_permissions(meta.permissions())
            .map_err(|e| e.to_string())?;
    }
    tmp.persist(path).map(|_| ()).map_err(|e| e.to_string())
}

async fn configure(spec: &McpSetupSpec, launcher: &Path) -> Result<(), String> {
    let path = config_path(spec)?;
    configure_path(spec, launcher, path).await
}

fn config_path(spec: &McpSetupSpec) -> Result<PathBuf, String> {
    if matches!(spec, McpSetupSpec::Codex {cli} if cli == "tcodex") {
        return dirs::home_dir()
            .map(|home| home.join(".tcodex/config.toml"))
            .ok_or("Missing home directory".into());
    }
    crate::memory_mcp::config_check_paths(spec)
        .into_iter()
        .next()
        .ok_or("Missing user configuration path".into())
}

async fn configure_path(spec: &McpSetupSpec, launcher: &Path, path: PathBuf) -> Result<(), String> {
    let parent = path.parent().ok_or("Missing configuration directory")?;
    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    if matches!(spec, McpSetupSpec::Codex { .. }) {
        return ensure_codex_session_env(&path, launcher);
    }
    let mut value: Value = match tokio::fs::read(&path).await {
        Ok(bytes) => {
            serde_json::from_slice(&bytes).map_err(|e| format!("Invalid MCP configuration: {e}"))?
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => json!({}),
        Err(e) => return Err(e.to_string()),
    };
    let object = value
        .as_object_mut()
        .ok_or("MCP configuration must be an object")?;
    let servers = object
        .entry("mcpServers")
        .or_insert(json!({}))
        .as_object_mut()
        .ok_or("mcpServers must be an object")?;
    if let Some(existing) = servers.get_mut(NAME) {
        if existing["command"].as_str() != launcher.to_str() {
            let args = existing["args"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .map(|v| v.as_str().unwrap_or_default())
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            if !legacy_windows(existing["command"].as_str(), &args) {
                return Err("An unmanaged kode-shared-services MCP entry already exists; rename it before configuring".into());
            }
            existing["command"] = json!(launcher);
        }
    }
    let entry = servers
        .entry(NAME)
        .or_insert_with(|| json!({"command":launcher, "args":launcher_args()}));
    if matches!(spec, McpSetupSpec::JsonMerge { .. }) {
        if entry["env"].is_null() {
            entry["env"] = json!({});
        }
        let env = entry["env"]
            .as_object_mut()
            .ok_or("Shared MCP env must be an object")?;
        for &name in SESSION_ENV {
            env.insert(name.into(), json!(format!("${{env:{name}}}")));
        }
    }
    atomic_json(&path, &value)
}

fn atomic_json(path: &Path, data: &Value) -> Result<(), String> {
    let mut tmp = tempfile::NamedTempFile::new_in(path.parent().ok_or("Missing directory")?)
        .map_err(|e| e.to_string())?;
    serde_json::to_writer_pretty(&mut tmp, data).map_err(|e| e.to_string())?;
    if let Ok(meta) = std::fs::metadata(path) {
        tmp.as_file()
            .set_permissions(meta.permissions())
            .map_err(|e| e.to_string())?;
    }
    tmp.persist(path).map_err(|e| e.to_string())?;
    Ok(())
}
// Wrapper profiles opt out of normal global MCP setup. Only synthesize a
// registration for an explicitly selected rollout backend.
fn rollout_spec(key: &str) -> Option<McpSetupSpec> {
    match key {
        "tcodex" => Some(McpSetupSpec::Codex { cli: key.into() }),
        "tclaude" | "claude-internal" => Some(McpSetupSpec::Claude { cli: key.into() }),
        _ => None,
    }
}

fn retain_standalone(spec: &McpSetupSpec) -> Result<(), String> {
    let path = config_path(spec)?;
    let binary = kode_memory::hook_setup::resolve_named_binary("kode-memory-mcp")
        .ok_or("Cannot roll out without a standalone recovery binary")?;
    kode_bridge::headless_mcp::ensure_standalone(
        &path,
        &binary,
        &kode_memory::runtime_context::project_scope_root(),
        matches!(spec, McpSetupSpec::JsonMerge { .. }),
    )
    .map_err(|e| e.to_string())
}

static SETUP: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
async fn setup(
    backends: HashMap<String, BackendConfig>,
    saved_only: bool,
) -> Result<Vec<Outcome>, String> {
    let _guard = SETUP.lock().await;
    let launcher = launcher().await?;
    let dir = root()?;
    let _lock = kode_memory::runtime_context::lock_runtime(&dir).map_err(|e| e.to_string())?;
    let marker = dir.join("shared-mcp.json");
    let mut configured = tokio::fs::read(&marker)
        .await
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .and_then(|value| value["backends"].as_array().cloned())
        .unwrap_or_default();
    let defaults = kode_memory::runtime_context::shared_defaults();
    let mut outcomes = vec![];
    for (key, backend) in backends
        .into_iter()
        .filter(|(_, backend)| backend.is_enabled())
    {
        let rollout = defaults.contains(&key);
        if saved_only && !rollout && !configured.contains(&json!(key)) {
            continue;
        }
        let Some(spec) = backend
            .mcp_setup
            .or_else(|| if rollout { rollout_spec(&key) } else { None })
        else {
            continue;
        };
        let result = async {
            if rollout {
                retain_standalone(&spec)?;
            }
            configure(&spec, &launcher).await
        }
        .await;
        if result.is_err() {
            if rollout {
                configured.retain(|k| k != &key);
            }
            kode_memory::runtime_context::event("drift_detected", json!({"backend":key}));
        }
        if result.is_ok() && !configured.contains(&json!(key)) {
            configured.push(json!(key));
        }
        outcomes.push(Outcome {
            backend: key,
            success: result.is_ok(),
            error: result.err(),
        });
    }
    atomic_json(&marker, &json!({"backends":configured}))?;
    Ok(outcomes)
}
pub async fn setup_shared_services(
    state: State<crate::state::AppState>,
) -> Result<Vec<Outcome>, String> {
    // Ensure the backend is ready before modifying an Agent's MCP launcher.
    crate::backend_runtime::call("/integrations", None).await?;
    let backends = state.ctx.backend_configs.read().clone();
    setup(backends, false).await
}
pub fn start_saved(backends: HashMap<String, BackendConfig>) {
    crate::runtime::spawn(async move {
        let mut saved = kode_memory::runtime_context::registered_backends();
        saved.extend(kode_memory::runtime_context::shared_defaults());
        let backends: HashMap<_, _> = backends
            .into_iter()
            .filter(|(key, _)| saved.contains(key))
            .collect();
        if !backends.is_empty() {
            if let Err(error) = setup(backends, true).await {
                tracing::warn!(%error,"Shared MCP setup unavailable");
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn codex_migration_only_adds_dynamic_session_markers() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("config.toml");
        std::fs::write(
            &path,
            r#"[mcp_servers.kode-shared-services]
command = "launcher"
env_vars = ["USER_SETTING", "KODE_HOST"]
"#,
        )
        .unwrap();
        assert!(ensure_codex_session_env(&path, Path::new("other")).is_err());
        ensure_codex_session_env(&path, Path::new("launcher")).unwrap();
        let after = std::fs::read_to_string(&path).unwrap();
        ensure_codex_session_env(&path, Path::new("launcher")).unwrap();
        assert_eq!(after, std::fs::read_to_string(path).unwrap());
        assert!(after.contains("USER_SETTING"));
        for key in SESSION_ENV {
            assert_eq!(after.matches(key).count(), 1);
        }
    }

    #[test]
    fn new_codex_config_preserves_hook_trust_and_enables_review_safe_tools() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("config.toml");
        let hooks = "[hooks.state]\ntrusted_hash = 'unchanged'\n";
        std::fs::write(&path, hooks).unwrap();
        ensure_codex_session_env(&path, Path::new("launcher")).unwrap();
        let text = std::fs::read_to_string(path).unwrap();
        assert!(text.starts_with(hooks));
        assert!(text.contains("disabled_tools") && text.contains("memory_propose"));
    }

    #[tokio::test]
    async fn json_setup_is_idempotent_preserves_user_entries_and_rejects_collisions() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("mcp.json");
        tokio::fs::write(
            &path,
            br#"{"userSetting":true,"mcpServers":{"personal":{"command":"user-server"}}}"#,
        )
        .await
        .unwrap();
        let spec = McpSetupSpec::JsonMerge {
            config_path: path.to_string_lossy().into_owned(),
        };
        let launcher = root.path().join("shared-session-mcp");
        configure(&spec, &launcher).await.unwrap();
        configure(&spec, &launcher).await.unwrap();
        let bytes = tokio::fs::read(&path).await.unwrap();
        let config: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(config["userSetting"], true);
        assert_eq!(config["mcpServers"]["personal"]["command"], "user-server");
        assert_eq!(config["mcpServers"].as_object().unwrap().len(), 2);
        for key in SESSION_ENV {
            assert_eq!(
                config["mcpServers"][NAME]["env"][*key],
                format!("${{env:{key}}}")
            );
        }
        assert!(configure(&spec, &root.path().join("other-launcher"))
            .await
            .unwrap_err()
            .contains("unmanaged"));
        assert_eq!(tokio::fs::read(&path).await.unwrap(), bytes);
    }
}
