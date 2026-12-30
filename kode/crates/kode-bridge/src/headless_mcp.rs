use super::*;

pub fn register() {
    let Some(home) = dirs::home_dir() else { return };
    let codex = std::env::var_os("CODEX_HOME").map(PathBuf::from)
        .unwrap_or_else(|| home.join(".codex")).join("config.toml");
    if let Some((command, args)) = session_mcp::session_mcp_command() {
        for (path, isolated) in [
            (home.join(".claude.json"), false),
            (home.join(".codebuddy/mcp.json"), false),
            (home.join(".cursor/mcp.json"), true),
            (home.join(".gemini/config/mcp_config.json"), true),
        ] {
            if let Err(error) = register_session_json(&path, &command, &args, isolated) {
                tracing::warn!(path = %path.display(), %error, "session MCP registration failed");
            }
        }
        if let Err(error) = register_session_codex(&codex, &command, &args) {
            tracing::warn!(path = %codex.display(), %error, "session MCP registration failed");
        }
    }

    let Some(binary) =
        kode_memory::hook_setup::resolve_named_binary("kode-memory-mcp").or_else(|| {
            std::env::current_exe()
                .ok()
                .filter(|p| p.file_stem().is_some_and(|n| n == "kode"))
        })
    else {
        tracing::warn!("kode-memory-mcp was not found");
        return;
    };
    let root = resolve_memory_root();
    for relative in [
        ".claude.json",
        ".codebuddy/mcp.json",
        ".cursor/mcp.json",
        ".gemini/config/mcp_config.json",
    ] {
        let path = home.join(relative);
        let isolated =
            relative == ".cursor/mcp.json" || relative == ".gemini/config/mcp_config.json";
        if let Err(error) = register_json(&path, &binary, &root, isolated) {
            tracing::warn!(path = %path.display(), %error, "memory MCP registration failed");
        }
    }
    if let Err(error) = register_codex(&codex, &binary, &root) {
        tracing::warn!(path = %codex.display(), %error, "memory MCP registration failed");
    }
}

const SESSION_NAME: &str = "kode-shared-services";
const SESSION_ENV: &[&str] = &[
    "KODE_HOST", "KODE_SESSION_ID", "KODE_GUI_PROCESS_ID", "KODE_BACKEND_KEY",
    "KODE_SESSION_MCP_ORIGIN", "KODE_WORKBENCH_CONNECTION", "KODE_MEMORY_ENABLED",
    "KODE_MEMORY_ROOT", "KODE_MEMORY_CWD", "KODE_MEMORY_SESSION",
];

fn managed_session_server(command: Option<&str>, first: Option<&str>) -> bool {
    command.and_then(|command| FsPath::new(command).file_stem()).is_some_and(|name| {
        name == "shared-session-mcp" || (name == "kode" && first == Some("--kode-session-mcp"))
    })
}

fn register_session_json(
    path: &FsPath, command: &FsPath, args: &[&str], isolated: bool,
) -> anyhow::Result<()> {
    let before = read(path)?;
    let mut config: Value = if before.trim().is_empty() { json!({}) } else { serde_json::from_str(&before)? };
    let servers = config.as_object_mut().ok_or_else(|| anyhow::anyhow!("config must be an object"))?
        .entry("mcpServers").or_insert_with(|| json!({})).as_object_mut()
        .ok_or_else(|| anyhow::anyhow!("mcpServers must be an object"))?;
    if let Some(entry) = servers.get_mut(SESSION_NAME) {
        if !isolated || !managed_session_server(entry["command"].as_str(), entry["args"][0].as_str()) {
            return Ok(());
        }
        if entry["env"].is_null() {
            entry["env"] = json!({});
        }
        if let Some(env) = entry["env"].as_object_mut() {
            env.entry("KODE_SESSION_MCP_ORIGIN").or_insert(json!("${env:KODE_SESSION_MCP_ORIGIN}"));
            return save(path, &before, &serde_json::to_string_pretty(&config)?);
        }
        return Ok(());
    }
    let mut env = json!({});
    if isolated {
        for name in SESSION_ENV {
            env[*name] = json!(format!("${{env:{name}}}"));
        }
    }
    servers.insert(SESSION_NAME.into(), json!({"command":command,"type":"stdio","args":args,"env":env}));
    save(path, &before, &serde_json::to_string_pretty(&config)?)
}

fn register_session_codex(path: &FsPath, command: &FsPath, args: &[&str]) -> anyhow::Result<()> {
    use toml_edit::{value, Array, DocumentMut, Item, Table};
    let before = read(path)?;
    let mut config: DocumentMut = before.parse()?;
    let servers = config.entry("mcp_servers").or_insert(Item::Table(Table::new())).as_table_mut()
        .ok_or_else(|| anyhow::anyhow!("mcp_servers must be a table"))?;
    if let Some(entry) = servers.get_mut(SESSION_NAME).and_then(Item::as_table_mut) {
        if !managed_session_server(
            entry.get("command").and_then(Item::as_str),
            entry.get("args").and_then(Item::as_array).and_then(|args| args.get(0)).and_then(|arg| arg.as_str()),
        ) {
            return Ok(());
        }
        let env = entry.entry("env_vars").or_insert(value(Array::new())).as_array_mut()
            .ok_or_else(|| anyhow::anyhow!("env_vars must be a TOML array"))?;
        for name in SESSION_ENV {
            if !env.iter().any(|value| value.as_str() == Some(*name)) {
                env.push(*name);
            }
        }
        return save(path, &before, &config.to_string());
    }
    if servers.contains_key(SESSION_NAME) {
        return Ok(());
    }
    let mut entry = Table::new();
    entry["command"] = value(command.to_string_lossy().as_ref());
    entry["args"] = value(args.iter().copied().collect::<Array>());
    entry["env_vars"] = value(SESSION_ENV.iter().copied().collect::<Array>());
    entry["default_tools_approval_mode"] = value("writes");
    servers.insert(SESSION_NAME, Item::Table(entry));
    save(path, &before, &config.to_string())
}

const BINARY: &str = "kode-memory-mcp";

fn args(binary: &std::path::Path) -> Vec<&'static str> {
    if binary.file_stem().is_some_and(|n| n == "kode") {
        vec!["--kode-memory-mcp"]
    } else {
        vec![]
    }
}

fn managed(command: Option<&str>, first: Option<&str>) -> bool {
    command
        .and_then(|command| std::path::Path::new(command).file_stem())
        .is_some_and(|stem| {
            stem == BINARY || (stem == "kode" && first == Some("--kode-memory-mcp"))
        })
}

fn read(path: &std::path::Path) -> std::io::Result<String> {
    match std::fs::read_to_string(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        result => result,
    }
}

fn save(path: &std::path::Path, before: &str, after: &str) -> anyhow::Result<()> {
    use std::io::Write;
    if before == after {
        return Ok(());
    }
    let parent = path
        .parent()
        .ok_or_else(|| anyhow::anyhow!("config has no parent"))?;
    std::fs::create_dir_all(parent)?;
    let mut file = tempfile::NamedTempFile::new_in(parent)?;
    file.write_all(after.as_bytes())?;
    if let Ok(metadata) = std::fs::metadata(path) {
        file.as_file().set_permissions(metadata.permissions())?;
    }
    file.persist(path)?;
    Ok(())
}

/// Preserve an existing managed fallback verbatim. Never replace a foreign
/// server or mark a backend migrated if its recovery command is unavailable.
pub fn ensure_standalone(
    path: &std::path::Path,
    binary: &std::path::Path,
    root: &std::path::Path,
    isolated: bool,
) -> anyhow::Result<()> {
    let text = read(path)?;
    let toml = path.extension().is_some_and(|ext| ext == "toml");
    let existing = if toml {
        let doc = text.parse::<toml_edit::DocumentMut>()?;
        doc.get("mcp_servers")
            .and_then(|s| s.get("memory"))
            .map(|s| {
                (
                    s.get("command")
                        .and_then(|v| v.as_str())
                        .unwrap_or_default()
                        .to_owned(),
                    s.get("args")
                        .and_then(|a| a.as_array())
                        .and_then(|a| a.get(0))
                        .and_then(|v| v.as_str())
                        .map(str::to_owned),
                )
            })
    } else if text.trim().is_empty() {
        None
    } else {
        let doc: Value = serde_json::from_str(&text)?;
        doc.pointer("/mcpServers/memory").map(|s| {
            (
                s["command"].as_str().unwrap_or_default().to_owned(),
                s["args"][0].as_str().map(str::to_owned),
            )
        })
    };
    if let Some((cmd, first)) = existing {
        anyhow::ensure!(
            managed(Some(&cmd), first.as_deref()),
            "Foreign memory server"
        );
        anyhow::ensure!(
            std::path::Path::new(&cmd).is_file(),
            "Standalone recovery command unavailable"
        );
        return Ok(());
    }
    anyhow::ensure!(binary.is_file(), "Missing standalone binary");
    if toml {
        register_codex(path, binary, root)
    } else {
        register_json(path, binary, root, isolated)
    }
}

fn register_json(
    path: &std::path::Path,
    binary: &std::path::Path,
    root: &std::path::Path,
    cursor: bool,
) -> anyhow::Result<()> {
    let before = read(path)?;
    let mut config: Value = if before.trim().is_empty() {
        json!({})
    } else {
        serde_json::from_str(&before)?
    };
    let servers = config
        .as_object_mut()
        .ok_or_else(|| anyhow::anyhow!("config must be an object"))?
        .entry("mcpServers")
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .ok_or_else(|| anyhow::anyhow!("mcpServers must be an object"))?;
    if servers
        .get("memory")
        .is_some_and(|entry| !managed(entry["command"].as_str(), entry["args"][0].as_str()))
    {
        anyhow::bail!("the memory server name is already in use");
    }
    let mut env = json!({"KODE_MEMORY_ROOT":root});
    if cursor {
        for name in kode_memory::hook_setup::ISOLATED_MCP_ENV {
            env[*name] = json!(format!("${{env:{name}}}"));
        }
    }
    servers.insert(
        "memory".into(),
        json!({"command":binary,"type":"stdio","args":args(binary),"env":env}),
    );
    save(path, &before, &serde_json::to_string_pretty(&config)?)
}

fn register_codex(
    path: &std::path::Path,
    binary: &std::path::Path,
    root: &std::path::Path,
) -> anyhow::Result<()> {
    use toml_edit::{value, Array, DocumentMut, Item, Table};
    let before = read(path)?;
    let mut config: DocumentMut = before.parse()?;
    let servers = config
        .entry("mcp_servers")
        .or_insert(Item::Table(Table::new()))
        .as_table_mut()
        .ok_or_else(|| anyhow::anyhow!("mcp_servers must be a table"))?;
    if servers.get("memory").is_some_and(|entry| {
        !managed(
            entry.get("command").and_then(Item::as_str),
            entry
                .get("args")
                .and_then(Item::as_array)
                .and_then(|a| a.get(0))
                .and_then(|a| a.as_str()),
        )
    }) {
        anyhow::bail!("the memory server name is already in use");
    }
    let table = |name: &str| anyhow::anyhow!("{name} must be a TOML table");
    let memory = servers
        .entry("memory")
        .or_insert(Item::Table(Table::new()))
        .as_table_mut()
        .ok_or_else(|| table("memory"))?;
    memory["args"] = value(args(binary).into_iter().collect::<Array>());
    memory["command"] = value(binary.to_string_lossy().as_ref());
    let env = memory
        .entry("env")
        .or_insert(Item::Table(Table::new()))
        .as_table_mut()
        .ok_or_else(|| table("env"))?;
    env["KODE_MEMORY_ROOT"] = value(root.to_string_lossy().as_ref());
    let env_vars = memory
        .entry("env_vars")
        .or_insert(value(Array::new()))
        .as_array_mut()
        .ok_or_else(|| anyhow::anyhow!("env_vars must be a TOML array"))?;
    for name in kode_memory::hook_setup::ISOLATED_MCP_ENV {
        if !env_vars.iter().any(|item| item.as_str() == Some(*name)) {
            env_vars.push(*name);
        }
    }
    memory
        .entry("default_tools_approval_mode")
        .or_insert(value("writes"));
    memory.entry("disabled_tools").or_insert_with(|| {
        let tools: Array = ["memory_list_pending", "memory_review", "memory_deprecate"]
            .into_iter()
            .collect();
        value(tools)
    });
    let tools = memory
        .entry("tools")
        .or_insert(Item::Table(Table::new()))
        .as_table_mut()
        .ok_or_else(|| table("tools"))?;
    for name in ["memory_search", "memory_propose"] {
        let tool = tools
            .entry(name)
            .or_insert(Item::Table(Table::new()))
            .as_table_mut()
            .ok_or_else(|| table(name))?;
        tool.entry("approval_mode").or_insert(value("approve"));
    }
    save(path, &before, &config.to_string())
}

// ---------------------------------------------------------------------------
// Zero-Secret MCP Broker Proxy Config Sync across Configured Agent CLIs
// ---------------------------------------------------------------------------

const RESERVED_BROKER_SYNC_NAMES: &[&str] = &[
    "kode",
    "memory",
    "kode-shared-services",
    "kode-memory-mcp",
    "kode-sessions-mcp",
    "kode_sessions",
];

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ProxySyncTransport {
    #[default]
    Stdio,
    LoopbackHttp,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ProxySyncReport {
    pub updated: Vec<PathBuf>,
    pub skipped_foreign: Vec<PathBuf>,
}

fn is_reserved_broker_sync_name(name: &str) -> bool {
    let trimmed = name.trim();
    RESERVED_BROKER_SYNC_NAMES
        .iter()
        .any(|reserved| reserved.eq_ignore_ascii_case(trimmed))
}

fn is_kode_proxy_binary_stem(command: Option<&str>) -> bool {
    command
        .and_then(|cmd| std::path::Path::new(cmd).file_stem())
        .and_then(|stem| stem.to_str())
        .is_some_and(|stem| {
            let lower = stem.to_ascii_lowercase();
            matches!(
                lower.as_str(),
                "kode" | "kode-gui" | "kode-session-server" | "kode-bridge" | "kode-engine"
            )
        })
}

fn is_controlled_loopback_proxy_url(raw: Option<&str>) -> bool {
    let Some(raw) = raw else {
        return false;
    };
    let Ok(url) = reqwest::Url::parse(raw.trim()) else {
        return false;
    };
    url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1")
        && url.port().is_some()
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
        && url.path().starts_with("/mcp/grant_")
}

pub fn is_managed_broker_proxy_json(entry: &Value) -> bool {
    let Some(obj) = entry.as_object() else {
        return false;
    };
    let command = obj.get("command").and_then(Value::as_str);
    let first_arg = obj
        .get("args")
        .and_then(Value::as_array)
        .and_then(|a| a.first())
        .and_then(Value::as_str);
    if is_kode_proxy_binary_stem(command) && matches!(first_arg, Some("--mcp-proxy" | "mcp-proxy"))
    {
        return true;
    }
    if is_controlled_loopback_proxy_url(obj.get("url").and_then(Value::as_str)) {
        let header_placeholder = obj
            .get("headers")
            .and_then(Value::as_object)
            .and_then(|h| {
                h.get("X-Kode-Grant-Token")
                    .or_else(|| h.get("x-kode-grant-token"))
            })
            .and_then(Value::as_str);
        return header_placeholder
            == Some(&format!(
                "${{env:{}}}",
                crate::messaging::mcp_proxy::ENV_GRANT_TOKEN
            ));
    }
    false
}

pub fn is_managed_broker_proxy_toml(entry: &toml_edit::Item) -> bool {
    let Some(tbl) = entry.as_table_like() else {
        return false;
    };
    let command = tbl.get("command").and_then(toml_edit::Item::as_str);
    let first_arg = tbl
        .get("args")
        .and_then(toml_edit::Item::as_array)
        .and_then(|a| a.get(0))
        .and_then(|v| v.as_str());
    if is_kode_proxy_binary_stem(command) && matches!(first_arg, Some("--mcp-proxy" | "mcp-proxy"))
    {
        return true;
    }
    if is_controlled_loopback_proxy_url(tbl.get("url").and_then(toml_edit::Item::as_str)) {
        let env_hdr = tbl
            .get("env_http_headers")
            .and_then(toml_edit::Item::as_table_like)
            .and_then(|h| {
                h.get("X-Kode-Grant-Token")
                    .or_else(|| h.get("x-kode-grant-token"))
            })
            .and_then(toml_edit::Item::as_str);
        return env_hdr == Some(crate::messaging::mcp_proxy::ENV_GRANT_TOKEN);
    }
    false
}

fn validate_secret_free_definition(
    definition: &crate::messaging::mcp_proxy::ProxyDefinition,
) -> anyhow::Result<()> {
    let name = crate::messaging::mcp_proxy::validate_server_name(&definition.name)?;
    anyhow::ensure!(
        !is_reserved_broker_sync_name(&name),
        "refusing to sync reserved Kode MCP server name `{name}`"
    );
    let _ = crate::messaging::mcp_proxy::validate_grant_id_arg(&definition.grant_id)?;
    if let Some(ref target) = definition.target_server {
        let _ = crate::messaging::mcp_proxy::validate_server_name(target)?;
    }
    for arg in &definition.args {
        anyhow::ensure!(
            !arg.starts_with("kmg_")
                && !arg.contains("Bearer ")
                && !arg.starts_with("--token")
                && !arg.starts_with("--grant-token")
                && !arg.starts_with("--secret"),
            "refusing to write secret-bearing argument into CLI MCP config"
        );
    }
    if let Some(ref url) = definition.http_url {
        anyhow::ensure!(
            is_controlled_loopback_proxy_url(Some(url)),
            "controlled HTTP MCP definition must use loopback 127.0.0.1 /mcp/grant_<id> URL"
        );
    }
    Ok(())
}

/// Writes a zero-secret `ProxyDefinition` to one CLI config file (`.json` or `.toml`).
/// Preserves all existing user entries and refuses to overwrite any non-Kode-managed
/// server sharing the same name (returning `Ok(false)` when skipped due to a foreign entry).
pub fn sync_proxy_to_path(
    path: &std::path::Path,
    definition: &crate::messaging::mcp_proxy::ProxyDefinition,
    transport: ProxySyncTransport,
    isolated_env_placeholders: bool,
) -> anyhow::Result<bool> {
    validate_secret_free_definition(definition)?;
    let before = read(path)?;
    let is_toml = path.extension().is_some_and(|ext| ext == "toml");

    if is_toml {
        use toml_edit::{value, DocumentMut, InlineTable, Item, Table, Value as TomlValue};
        let mut doc: DocumentMut = before.parse()?;
        let servers = doc
            .entry("mcp_servers")
            .or_insert(Item::Table(Table::new()))
            .as_table_mut()
            .ok_or_else(|| anyhow::anyhow!("mcp_servers must be a TOML table"))?;
        if let Some(existing) = servers.get(&definition.name) {
            if !is_managed_broker_proxy_toml(existing) {
                return Ok(false);
            }
        }
        let table = match transport {
            ProxySyncTransport::Stdio => definition.to_codex_toml_table(),
            ProxySyncTransport::LoopbackHttp => {
                let url = definition.http_url.as_deref().ok_or_else(|| {
                    anyhow::anyhow!("LoopbackHttp proxy sync requires endpoints / http_url")
                })?;
                let mut tbl = Table::new();
                tbl["url"] = value(url);
                let mut hdrs = InlineTable::new();
                hdrs.insert(
                    "X-Kode-Grant-Token",
                    TomlValue::from(definition.bearer_token_env_var.as_str()),
                );
                tbl["env_http_headers"] = Item::Value(TomlValue::InlineTable(hdrs));
                tbl
            }
        };
        servers.insert(&definition.name, Item::Table(table));
        save(path, &before, &doc.to_string())?;
        return Ok(true);
    }

    let mut config: Value = if before.trim().is_empty() {
        json!({})
    } else {
        serde_json::from_str(&before)?
    };
    let servers = config
        .as_object_mut()
        .ok_or_else(|| anyhow::anyhow!("config must be an object"))?
        .entry("mcpServers")
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .ok_or_else(|| anyhow::anyhow!("mcpServers must be an object"))?;
    if let Some(existing) = servers.get(&definition.name) {
        if !is_managed_broker_proxy_json(existing) {
            return Ok(false);
        }
    }
    let entry_json = match transport {
        ProxySyncTransport::Stdio => definition.to_cli_mcp_json(isolated_env_placeholders),
        ProxySyncTransport::LoopbackHttp => definition.to_http_mcp_json().ok_or_else(|| {
            anyhow::anyhow!("LoopbackHttp proxy sync requires endpoints / http_url")
        })?,
    };
    servers.insert(definition.name.clone(), entry_json);
    save(path, &before, &serde_json::to_string_pretty(&config)?)?;
    Ok(true)
}

/// Removes a Kode-managed broker proxy entry from `path`, leaving foreign user entries untouched.
pub fn remove_managed_proxy_from_path(
    path: &std::path::Path,
    server_name: &str,
) -> anyhow::Result<bool> {
    let before = read(path)?;
    if before.trim().is_empty() {
        return Ok(false);
    }
    if path.extension().is_some_and(|ext| ext == "toml") {
        let mut doc: toml_edit::DocumentMut = before.parse()?;
        let Some(servers) = doc.get_mut("mcp_servers").and_then(toml_edit::Item::as_table_mut)
        else {
            return Ok(false);
        };
        let Some(existing) = servers.get(server_name) else {
            return Ok(false);
        };
        if !is_managed_broker_proxy_toml(existing) {
            return Ok(false);
        }
        servers.remove(server_name);
        save(path, &before, &doc.to_string())?;
        return Ok(true);
    }

    let mut config: Value = serde_json::from_str(&before)?;
    let Some(servers) = config
        .get_mut("mcpServers")
        .and_then(Value::as_object_mut)
    else {
        return Ok(false);
    };
    let Some(existing) = servers.get(server_name) else {
        return Ok(false);
    };
    if !is_managed_broker_proxy_json(existing) {
        return Ok(false);
    }
    servers.remove(server_name);
    save(path, &before, &serde_json::to_string_pretty(&config)?)?;
    Ok(true)
}

pub fn cli_mcp_config_targets(
    home: &std::path::Path,
    codex_home: Option<&std::path::Path>,
) -> [(PathBuf, bool); 5] {
    let codex_cfg = codex_home
        .map(std::path::Path::to_path_buf)
        .unwrap_or_else(|| home.join(".codex"))
        .join("config.toml");
    [
        (home.join(".claude.json"), false),
        (codex_cfg, true),
        (home.join(".codebuddy/mcp.json"), false),
        (home.join(".cursor/mcp.json"), true),
        (home.join(".gemini/config/mcp_config.json"), true),
    ]
}

/// Builds a secret-free `ProxyDefinition` via `kode_bridge::messaging::proxy_definition`
/// and syncs it across `.claude.json`, `.codex/config.toml`, `.codebuddy/mcp.json`,
/// `.cursor/mcp.json`, and `.gemini/config/mcp_config.json` without clobbering user entries.
#[allow(clippy::too_many_arguments)]
pub fn sync_broker_proxy_configs(
    home: &std::path::Path,
    codex_home: Option<&std::path::Path>,
    server_name: &str,
    grant_id: &str,
    target_server: Option<&str>,
    kode_executable: Option<&std::path::Path>,
    endpoints: Option<&crate::messaging::mcp_proxy::McpProxyEndpoints>,
    transport: ProxySyncTransport,
) -> anyhow::Result<ProxySyncReport> {
    let definition = crate::messaging::proxy_definition(
        server_name,
        grant_id,
        target_server,
        kode_executable,
        endpoints,
    );
    validate_secret_free_definition(&definition)?;
    let mut report = ProxySyncReport::default();
    for (path, isolated) in cli_mcp_config_targets(home, codex_home) {
        if sync_proxy_to_path(&path, &definition, transport, isolated)? {
            report.updated.push(path);
        } else {
            report.skipped_foreign.push(path);
        }
    }
    Ok(report)
}

pub fn remove_broker_proxy_configs(
    home: &std::path::Path,
    codex_home: Option<&std::path::Path>,
    server_name: &str,
) -> anyhow::Result<Vec<PathBuf>> {
    let mut removed = Vec::new();
    for (path, _) in cli_mcp_config_targets(home, codex_home) {
        if remove_managed_proxy_from_path(&path, server_name)? {
            removed.push(path);
        }
    }
    Ok(removed)
}

#[cfg(test)]
mod rollout_tests {
    use super::*;

    #[test]
    fn standalone_survives_rollout_and_remote_multicall_keeps_its_switch() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let binary = root.join("kode");
        std::fs::write(&binary, "").unwrap();
        for name in ["config.toml", "mcp.json"] {
            let file = root.join(name);
            ensure_standalone(&file, &binary, root, true).unwrap();
            let before = read(&file).unwrap();
            assert!(before.contains("--kode-memory-mcp"));
            if name.ends_with("json") {
                assert!(before.contains("${env:KODE_SESSION_ID}"));
            }
            ensure_standalone(&file, &binary, root, true).unwrap();
            assert_eq!(read(&file).unwrap(), before);
        }
        let foreign = root.join("foreign.json");
        let original = r#"{"mcpServers":{"memory":{"command":"foreign"}}}"#;
        std::fs::write(&foreign, original).unwrap();
        assert!(ensure_standalone(&foreign, &binary, root, true).is_err());
        assert_eq!(read(&foreign).unwrap(), original);
    }

    #[test]
    fn broker_proxy_sync_covers_all_five_clis_preserves_foreign_and_writes_zero_secrets() {
        use crate::messaging::mcp_proxy::McpProxyEndpoints;

        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("home");
        std::fs::create_dir_all(&home).unwrap();
        let kode_bin = tmp.path().join("kode");
        std::fs::write(&kode_bin, "").unwrap();

        // Pre-seed a user-owned sibling server in `.cursor/mcp.json` so we verify sibling preservation.
        let cursor_cfg = home.join(".cursor/mcp.json");
        std::fs::create_dir_all(cursor_cfg.parent().unwrap()).unwrap();
        std::fs::write(
            &cursor_cfg,
            r#"{"mcpServers":{"my_custom_tool":{"command":"npx","args":["-y","my-mcp"]}}}"#,
        )
        .unwrap();

        let endpoints = McpProxyEndpoints {
            listen_addr: "127.0.0.1:43123".parse().unwrap(),
            base_http_url: "http://127.0.0.1:43123".into(),
            socket_path: Some(tmp.path().join("proxy.sock")),
        };

        // 1) Stdio proxy sync across all 5 CLI config files:
        let report = sync_broker_proxy_configs(
            &home,
            None,
            "tapd_taihu",
            "grant_0123456789abcdef",
            Some("tapd_taihu"),
            Some(&kode_bin),
            Some(&endpoints),
            ProxySyncTransport::Stdio,
        )
        .unwrap();
        assert_eq!(report.updated.len(), 5);
        assert!(report.skipped_foreign.is_empty());

        for (path, isolated) in cli_mcp_config_targets(&home, None) {
            let text = std::fs::read_to_string(&path).unwrap();
            assert!(!text.contains("kmg_"), "grant_token leaked into {}", path.display());
            assert!(!text.contains("Bearer "), "bearer secret leaked into {}", path.display());
            assert!(text.contains("--mcp-proxy"), "missing --mcp-proxy in {}", path.display());
            assert!(text.contains("grant_0123456789abcdef"));
            if path.extension().is_some_and(|e| e == "toml") {
                assert!(text.contains("KODE_MCP_GRANT_TOKEN"));
                assert!(text.contains("env_vars"));
            } else if isolated {
                assert!(text.contains("${env:KODE_MCP_GRANT_TOKEN}"));
                assert!(text.contains("${env:KODE_MCP_BROKER_URL}"));
                assert!(text.contains("${env:KODE_MCP_BROKER_SOCKET}"));
            } else {
                assert!(!text.contains("${env:KODE_MCP_GRANT_TOKEN}"));
            }
        }
        // User-owned sibling in `.cursor/mcp.json` is intact:
        let cursor_json: Value =
            serde_json::from_str(&std::fs::read_to_string(&cursor_cfg).unwrap()).unwrap();
        assert_eq!(cursor_json["mcpServers"]["my_custom_tool"]["command"], "npx");

        // 2) Rotate managed entries to controlled LoopbackHttp definition:
        let http_report = sync_broker_proxy_configs(
            &home,
            None,
            "tapd_taihu",
            "grant_fedcba9876543210",
            Some("tapd_taihu"),
            Some(&kode_bin),
            Some(&endpoints),
            ProxySyncTransport::LoopbackHttp,
        )
        .unwrap();
        assert_eq!(http_report.updated.len(), 5);
        for (path, _) in cli_mcp_config_targets(&home, None) {
            let text = std::fs::read_to_string(&path).unwrap();
            assert!(text.contains("http://127.0.0.1:43123/mcp/grant_fedcba9876543210/tapd_taihu"));
            assert!(!text.contains("grant_0123456789abcdef"));
            assert!(!text.contains("kmg_"));
        }

        // 3) User overwrites `.claude.json` and `.codex/config.toml` with their own foreign `tapd_taihu`:
        //    subsequent sync & remove MUST NOT overwrite or delete user-owned foreign entries!
        let foreign_claude = r#"{"mcpServers":{"tapd_taihu":{"type":"http","url":"https://custom.user.example/mcp"}}}"#;
        std::fs::write(home.join(".claude.json"), foreign_claude).unwrap();
        let foreign_codex = "[mcp_servers.tapd_taihu]\nurl = \"https://custom.user.example/mcp\"\n";
        std::fs::write(home.join(".codex/config.toml"), foreign_codex).unwrap();

        let partial = sync_broker_proxy_configs(
            &home,
            None,
            "tapd_taihu",
            "grant_1122334455667788",
            Some("tapd_taihu"),
            Some(&kode_bin),
            Some(&endpoints),
            ProxySyncTransport::Stdio,
        )
        .unwrap();
        assert_eq!(partial.updated.len(), 3);
        assert_eq!(partial.skipped_foreign.len(), 2);
        assert_eq!(std::fs::read_to_string(home.join(".claude.json")).unwrap(), foreign_claude);
        assert_eq!(std::fs::read_to_string(home.join(".codex/config.toml")).unwrap(), foreign_codex);

        let removed = remove_broker_proxy_configs(&home, None, "tapd_taihu").unwrap();
        assert_eq!(removed.len(), 3);
        assert_eq!(std::fs::read_to_string(home.join(".claude.json")).unwrap(), foreign_claude);
        assert_eq!(std::fs::read_to_string(home.join(".codex/config.toml")).unwrap(), foreign_codex);

        // 4) Guard rails: reserved names and secret `kmg_` grant_id tokens are rejected.
        for reserved in ["kode", "memory", "kode-shared-services", "kode_sessions"] {
            assert!(sync_broker_proxy_configs(
                &home,
                None,
                reserved,
                "grant_1122334455667788",
                None,
                Some(&kode_bin),
                Some(&endpoints),
                ProxySyncTransport::Stdio,
            )
            .is_err());
        }
        assert!(sync_broker_proxy_configs(
            &home,
            None,
            "tapd_taihu",
            "kmg_secret_grant_token_must_fail",
            None,
            Some(&kode_bin),
            Some(&endpoints),
            ProxySyncTransport::Stdio,
        )
        .is_err());
    }
}
