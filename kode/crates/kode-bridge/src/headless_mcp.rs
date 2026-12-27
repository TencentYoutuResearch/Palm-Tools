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
}
