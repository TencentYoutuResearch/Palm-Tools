//! Kode backend catalog adapter. Network work stays off the UI thread;
//! native registrations are independent of GUI's opened-tabs snapshot.
use crate::persistence::PersistedState;
use kode_core::process::HideConsole;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;
#[derive(Deserialize, Serialize)]
struct Connection {
    url: String,
    token_file: std::path::PathBuf,
    server_command: Option<std::path::PathBuf>,
    server_config: Option<std::path::PathBuf>,
    #[serde(default)]
    server_args: Vec<String>,
    #[serde(default)]
    owner: Option<String>,
}
static START: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
/// Connection document shared by every frontend of the workbench service.
pub fn connection_path() -> anyhow::Result<std::path::PathBuf> {
    resolve_connection_path(std::env::var_os("KODE_WORKBENCH_CONNECTION"))
}

fn resolve_connection_path(
    value: Option<std::ffi::OsString>,
) -> anyhow::Result<std::path::PathBuf> {
    value
        .filter(|v| !v.is_empty())
        .map(std::path::PathBuf::from)
        .or_else(|| dirs::config_dir().map(|root| root.join("kode/workbench-connection.json")))
        .ok_or_else(|| anyhow::anyhow!("config directory unavailable"))
}
/// A finished `kode headless` removes the document but keeps the administrator
/// token and service config beside it: they are the workbench's identity, and a
/// fresh token would orphan the store it wrote.
async fn create_document(path: &std::path::Path) -> anyhow::Result<Connection> {
    let root = path
        .parent()
        .ok_or_else(|| anyhow::anyhow!("connection path has no parent"))?;
    tokio::fs::create_dir_all(root).await?;
    let token_file = root.join("workbench-admin.token");
    let server_config = root.join("workbench-server.json");
    if !tokio::fs::try_exists(&token_file).await? {
        let token = format!(
            "{}{}",
            uuid::Uuid::new_v4().simple(),
            uuid::Uuid::new_v4().simple()
        );
        tokio::fs::write(&token_file, token).await?;
    }
    if !tokio::fs::try_exists(&server_config).await? {
        tokio::fs::write(&server_config,serde_json::to_vec(&json!({"node_id":format!("local-{}",uuid::Uuid::new_v4().simple()),"database":root.join("workbench.sqlite"),"peers":[]}))?).await?;
    }
    let port = free_loopback_port()?;
    Ok(Connection {
        url: format!("http://127.0.0.1:{port}"),
        token_file,
        server_command: Some(std::env::current_exe()?),
        server_config: Some(server_config),
        server_args: vec!["--kode-workbench-server".into()],
        owner: None,
    })
}
pub async fn connection() -> anyhow::Result<(reqwest::Client, String, String)> {
    let path = connection_path()?;
    let _start = START.lock().await;
    if !tokio::fs::try_exists(&path).await? {
        let initial = create_document(&path).await?;
        tokio::fs::write(&path, serde_json::to_vec(&initial)?).await?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            for file in [path.as_path(), initial.token_file.as_path()] {
                tokio::fs::set_permissions(file, std::fs::Permissions::from_mode(0o600)).await?;
            }
            if let Some(config) = initial.server_config.as_deref() {
                tokio::fs::set_permissions(config, std::fs::Permissions::from_mode(0o600)).await?;
            }
        }
    }
    let mut config: Connection = serde_json::from_slice(&tokio::fs::read(&path).await?)?;
    let own = std::env::current_exe()?;
    // This app runs its own workbench service when the document describes one.
    // A document published by `kode headless` names the CLI instead; it is
    // attached to while that process runs and never re-pointed or killed here.
    let manages_service = config.server_args == ["--kode-workbench-server"];
    let desktop_owned = manages_service && config.owner.is_none();
    // The connection file keeps the path of whichever build created it (often a
    // dev build). A self-managed service runs from this app's own binary.
    if desktop_owned && config.server_command.as_deref() != Some(own.as_path()) {
        config.server_command = Some(own.clone());
        tokio::fs::write(&path, serde_json::to_vec(&config)?).await?;
    }
    validate_origin(&config.url)?;
    let token = tokio::fs::read_to_string(&config.token_file).await?;
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(std::time::Duration::from_secs(4))
        .redirect(reqwest::redirect::Policy::none())
        .build()?;
    let mut start_service = true;
    let health = client
        .get(node_url(&config.url))
        .bearer_auth(token.trim())
        .send()
        .await;
    match health {
        Ok(response) if response.status().is_success() => {
            start_service = false;
            if desktop_owned {
                let running: Value = response.json().await?;
                if replace_running_service(&running, &own) {
                    #[cfg(windows)]
                    {
                        start_service = stop_windows_service(&config, &running).await?;
                    }
                    #[cfg(not(windows))]
                    {
                        stop_service(&client, &node_url(&config.url), token.trim(), &running).await;
                        start_service = true;
                    }
                }
            }
        }
        // A workbench answered, but with another administrator token. Never
        // fight over an origin we do not own; report it instead.
        Ok(response) if matches!(response.status().as_u16(), 401 | 403) => {
            anyhow::bail!(
                "Workbench at {} rejected the administrator token (HTTP {})",
                config.url,
                response.status()
            )
        }
        // The documented port answers with no workbench routes: the host that
        // wrote this document is gone and something else took its port — very
        // often this app's own bridge, which shares the default port. Re-point
        // the document at a free port instead of failing every caller.
        Ok(response) if foreign_listener(response.status()) && manages_service => {
            tracing::warn!(stale = %config.url, status = %response.status(), "workbench document points at a non-workbench listener; starting the service on a free port");
            reseat(&path, &mut config, &own).await?;
        }
        Ok(response) => anyhow::bail!("Workbench health check failed: HTTP {}", response.status()),
        // Nothing listens there: start (or the spawn below reuses) the port.
        Err(_) => {}
    }
    if start_service {
        let command = config.server_command.as_ref().ok_or_else(|| {
            anyhow::anyhow!("Kode backend is not running; start its configured service")
        })?;
        let args = config
            .server_config
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("Kode backend service config is missing"))?;
        let url = reqwest::Url::parse(&config.url)?;
        let addr = format!(
            "{}:{}",
            url.host_str().unwrap_or("127.0.0.1"),
            url.port().unwrap_or(80)
        );
        std::process::Command::new(command)
            .hide_console()
            .args(&config.server_args)
            .args([
                "--config",
                &args.to_string_lossy(),
                "--token-file",
                &config.token_file.to_string_lossy(),
                "--bind",
                &addr,
            ])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()?;
        let mut ready = false;
        for _ in 0..30 {
            if client
                .get(node_url(&config.url))
                .bearer_auth(token.trim())
                .send()
                .await
                .is_ok_and(|response| response.status().is_success())
            {
                ready = true;
                break;
            };
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
        if !ready {
            anyhow::bail!("Kode backend could not start")
        }
    }
    Ok((
        client,
        format!(
            "{}/api/v1/messaging/workbench/documents/session-index",
            config.url.trim_end_matches('/')
        ),
        token.trim().into(),
    ))
}
fn node_url(origin: &str) -> String {
    format!("{}/api/v1/messaging/node", origin.trim_end_matches('/'))
}
fn validate_origin(origin: &str) -> anyhow::Result<()> {
    let url = reqwest::Url::parse(origin)?;
    if url.scheme() != "http"
        || !matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "::1"))
        || !url.username().is_empty()
    {
        anyhow::bail!("workbench backend must use an authenticated loopback origin")
    }
    Ok(())
}
/// A server answering these has no workbench route at that path: the port is
/// held by something else and the document pointing there is stale.
fn foreign_listener(status: reqwest::StatusCode) -> bool {
    matches!(status.as_u16(), 404 | 405 | 501)
}
fn free_loopback_port() -> anyhow::Result<u16> {
    Ok(std::net::TcpListener::bind("127.0.0.1:0")?
        .local_addr()?
        .port())
}
/// Move a stale document to a free port and hand it back to this app's own
/// service, so the next caller starts it there.
async fn reseat(
    path: &std::path::Path,
    config: &mut Connection,
    own: &std::path::Path,
) -> anyhow::Result<()> {
    config.url = format!("http://127.0.0.1:{}", free_loopback_port()?);
    config.server_command = Some(own.to_path_buf());
    config.server_args = vec!["--kode-workbench-server".into()];
    config.owner = None;
    tokio::fs::write(path, serde_json::to_vec(config)?).await?;
    Ok(())
}
/// Replace a running self-managed service only when its binary is older
/// than ours, so a newer build wins and two installs never ping-pong. The
/// path alone proves nothing: reinstalling the app over the same path leaves
/// the old build's service running with routes the new app needs.
fn replace_running_service(running: &Value, _own: &std::path::Path) -> bool {
    let (_, own_built) = kode_bridge::messaging::server_binary();
    match (
        running["executable"].as_str(),
        running["built_at"].as_u64(),
        own_built,
    ) {
        (Some(_), Some(theirs), Some(ours)) => theirs < ours,
        // Services predating these fields report no pid and cannot be stopped.
        _ => false,
    }
}
#[cfg(windows)]
async fn stop_windows_service(config: &Connection, running: &Value) -> anyhow::Result<bool> {
    let pid = running["pid"].as_u64().and_then(|v| u32::try_from(v).ok());
    let Some(pid) = pid.filter(|&p| p > 1 && p != std::process::id()) else {
        tracing::warn!("cannot verify old workbench PID, keeping current service");
        return Ok(false);
    };
    let Some(config_path) = config.server_config.clone() else { return Ok(false) };
    let token_path = config.token_file.clone();
    let executable = std::path::PathBuf::from(running["executable"].as_str().unwrap_or_default());
    tokio::task::spawn_blocking(move || {
        windows_upgrade::stop(pid, &executable, &config_path, &token_path)
    }).await?
}

#[cfg(any(windows, test))]
mod windows_upgrade;

#[cfg(not(windows))]
async fn stop_service(client: &reqwest::Client, node: &str, token: &str, running: &Value) {
    let Some(pid) = running["pid"].as_u64() else {
        return;
    };
    tracing::info!(pid, executable = ?running["executable"], "replacing workbench service from an older build");
    // SIGINT runs the service's graceful shutdown and releases its store lock.
    #[cfg(unix)]
    let _ = std::process::Command::new("kill")
        .args(["-INT", &pid.to_string()])
        .status();
    for _ in 0..50 {
        if client.get(node).bearer_auth(token).send().await.is_err() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
}
pub async fn load_tabs(fallback: &mut PersistedState) {
    let Ok((client, url, token)) = connection().await else {
        return;
    };
    load_tabs_from(&client, &url, &token, fallback).await;
}

async fn read_tab_source(client: &reqwest::Client, url: &str, token: &str) -> Option<Value> {
    client
        .get(url)
        .bearer_auth(token)
        .send()
        .await
        .ok()?
        .error_for_status()
        .ok()?
        .json()
        .await
        .ok()
}

async fn load_tabs_from(
    client: &reqwest::Client,
    url: &str,
    token: &str,
    fallback: &mut PersistedState,
) {
    let sessions_url = url.replace("/documents/session-index", "/sessions");
    let Some(catalog) = read_tab_source(client, &sessions_url, token).await else {
        return;
    };
    let Some(rows) = catalog["tabs"].as_array() else {
        return;
    };
    let workspaces_url = url.replace("/documents/session-index", "/documents/workspaces");
    let (index, workspaces) = tokio::join!(
        read_tab_source(client, url, token),
        read_tab_source(client, &workspaces_url, token),
    );
    let opened = index
        .as_ref()
        .and_then(|document| document.pointer("/value/gui/tabs"))
        .and_then(Value::as_array);
    let archived_ids = workspaces
        .as_ref()
        .and_then(|document| document.pointer("/value/global/archivedSessionIds"))
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    // The startup read is the baseline; a later read (a mode switch checking
    // the list) must not stand in for what this side last wrote.
    if let Some(opened) = opened {
        OPEN_BASE.lock().get_or_insert_with(|| opened.clone());
    }
    // A malformed entry must not prevent every other session from loading.
    fallback.tabs = opened_tabs(rows, opened.map(Vec::as_slice), &archived_ids)
        .into_iter()
        .filter_map(|row| serde_json::from_value(row.clone()).ok())
        .collect();
}

/// `/sessions` also lists every saved native conversation, which a CLI exit or
/// tab close intentionally keeps. Restore only what was open at last save, in
/// its order; without a saved snapshot (first run after migration) keep
/// the catalog. A terminal may still own an open thread whose DSH copy was
/// archived, so apply the local archive index only to runtime tabs.
fn opened_tabs<'a>(
    rows: &'a [Value],
    opened: Option<&'a [Value]>,
    archived_ids: &HashSet<&str>,
) -> Vec<&'a Value> {
    let archived_runtime = |tab: &Value| {
        tab["transport_kind"] == "runtime"
            && (tab["endpoint_id"].is_null() || tab["endpoint_id"]["kind"] == "local")
            && ["dsh_session_id", "session_id"]
                .into_iter()
                .filter_map(|key| tab[key].as_str())
                .any(|id| archived_ids.contains(id))
    };
    opened
        .unwrap_or(rows)
        .iter()
        .filter(|tab| !archived_runtime(tab))
        .map(|tab| {
            opened
                .and_then(|_| {
                    let key = open_key(tab);
                    rows.iter().find(|row| open_key(row) == key)
                })
                .unwrap_or(tab)
        })
        .filter(|tab| !archived_runtime(tab))
        .collect()
}

/// Identity of an open tab across endpoints. A tab whose CLI has not reported
/// its session yet is only ever equal to itself.
fn open_key(row: &Value) -> String {
    if row["session_id"].as_str().is_none_or(str::is_empty) {
        return format!("unsaved:{row}");
    }
    let endpoint = if row["endpoint_id"].is_null() || row["endpoint_id"]["kind"] == "local" {
        Value::Null
    } else {
        row["endpoint_id"]["id"].clone()
    };
    json!([endpoint, row["backend_key"], row["session_id"]]).to_string()
}

/// The open list as this frontend last read or wrote it.
static OPEN_BASE: parking_lot::Mutex<Option<Vec<Value>>> = parking_lot::Mutex::new(None);

/// The open list is shared: the dsh view opens and closes conversations in it
/// too. Merge against what this frontend last saw instead of overwriting, so a
/// conversation opened or closed there since is not undone here. A tab this
/// side changed wins; one it left untouched follows the other side.
fn merge_open_tabs(base: Option<&[Value]>, mine: &[Value], theirs: &[Value]) -> Vec<Value> {
    let find = |rows: &[Value], key: &str| rows.iter().find(|row| open_key(row) == key).cloned();
    let mut merged = Vec::new();
    for tab in mine {
        let key = open_key(tab);
        let untouched = base.is_some_and(|base| find(base, &key).as_ref() == Some(tab));
        match find(theirs, &key) {
            Some(other) if untouched => merged.push(other),
            // Untouched here and gone there: closed on the other side.
            None if untouched => {}
            _ => merged.push(tab.clone()),
        }
    }
    for tab in theirs {
        let key = open_key(tab);
        // Opened on the other side; without a baseline, keep it too.
        let new = base.is_none_or(|base| find(base, &key).is_none());
        if new && find(&merged, &key).is_none() {
            merged.push(tab.clone())
        }
    }
    merged
}
pub async fn save(state: &PersistedState) -> anyhow::Result<()> {
    let Ok((client, url, token)) = connection().await else {
        return Ok(());
    };
    for _ in 0..4 {
        let row: Value = client
            .get(&url)
            .bearer_auth(&token)
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        let mut value = row["value"].as_object().cloned().unwrap_or_default();
        let mut native = value
            .get("native_sessions")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        for tab in state.tabs.iter().filter(|tab| {
            !matches!(tab.endpoint_id, Some(kode_core::EndpointId::Remote { .. }))
                && tab.session_id.as_deref().is_some_and(|id| !id.is_empty())
        }) {
            let item = serde_json::to_value(tab)?;
            if let Some(existing) = native.iter_mut().find(|row| {
                row["backend_key"] == item["backend_key"] && row["session_id"] == item["session_id"]
            }) {
                for (key, value) in item.as_object().unwrap() {
                    existing[key] = value.clone();
                }
            } else {
                native.push(item);
            }
        }
        value.insert("native_sessions".into(), json!(native));
        let theirs = value
            .get("gui")
            .and_then(|gui| gui["tabs"].as_array())
            .cloned()
            .unwrap_or_default();
        let mine = state
            .tabs
            .iter()
            .map(serde_json::to_value)
            .collect::<Result<Vec<_>, _>>()?;
        let tabs = merge_open_tabs(OPEN_BASE.lock().as_deref(), &mine, &theirs);
        value.insert(
            "gui".into(),
            json!({"tabs":tabs,"endpoints":state.endpoints,"session_titles":state.session_titles}),
        );
        let response = client
            .post(&url)
            .bearer_auth(&token)
            .json(&json!({"expected_revision":row["revision"],"value":value}))
            .send()
            .await?;
        if response.status().is_success() {
            *OPEN_BASE.lock() = Some(tabs);
            return Ok(());
        }
        let text = response.text().await?;
        if !text.contains("configuration changed") {
            anyhow::bail!("cannot save shared session index: {text}")
        }
    }
    anyhow::bail!("shared session index changed repeatedly")
}

/// The only source of workspace choices, for local and SSH execution nodes.
async fn workspace_node(
    client: &reqwest::Client,
    document_url: &str,
    token: &str,
    bucket: &str,
) -> anyhow::Result<(String, String)> {
    let base = document_url
        .trim_end_matches("/documents/session-index")
        .to_owned();
    let hosts: Value = client
        .get(format!("{base}/workspaces/hosts"))
        .bearer_auth(token)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    if bucket == "local" {
        return Ok((
            base,
            hosts["local_node_id"]
                .as_str()
                .ok_or_else(|| anyhow::anyhow!("Kode backend identity missing"))?
                .into(),
        ));
    }
    let catalog: Value = client
        .get(format!("{base}/catalog"))
        .bearer_auth(token)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let endpoint = catalog["endpoints"]
        .as_array()
        .and_then(|rows| rows.iter().find(|row| row["id"].as_str() == Some(bucket)))
        .ok_or_else(|| anyhow::anyhow!("SSH endpoint has no Kode backend mapping"))?;
    let host = endpoint["ssh_host"]
        .as_str()
        .ok_or_else(|| anyhow::anyhow!("SSH endpoint has no execution host"))?;
    let port = endpoint["ssh_port"]
        .as_u64()
        .filter(|port| *port > 0 && *port <= 65535)
        .unwrap_or(22) as u16;
    if let Some(node) = mapped_workspace_node(&hosts, host, port) {
        return Ok((base, node.to_owned()));
    }
    let node = crate::remote_workbench::pair(client, &base, token, host, port, false).await?;
    Ok((base, node))
}
fn mapped_workspace_node<'a>(hosts: &'a Value, host: &str, port: u16) -> Option<&'a str> {
    hosts["hosts"].as_array()?.iter().find(|row| {
        row["ssh_host"].as_str() == Some(host)
            && row["ssh_port"].as_u64().unwrap_or(22) == u64::from(port)
    })?["node_id"]
        .as_str()
}
pub async fn workspace_paths(bucket: &str) -> anyhow::Result<Vec<String>> {
    let (client, url, token) = connection().await?;
    workspace_paths_from(&client, &url, &token, bucket).await
}
async fn workspace_paths_from(
    client: &reqwest::Client,
    url: &str,
    token: &str,
    bucket: &str,
) -> anyhow::Result<Vec<String>> {
    let (base, node) = workspace_node(client, url, token, bucket).await?;
    let result: Value = client
        .get(format!("{base}/workspaces"))
        .query(&[("node_id", node)])
        .bearer_auth(token)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    Ok(result["workspaces"]
        .as_array()
        .ok_or_else(|| anyhow::anyhow!("Invalid Kode workspace catalog"))?
        .iter()
        .filter_map(|row| row["path"].as_str().map(Into::into))
        .collect())
}
pub async fn ensure_workspace(bucket: &str, path: &str) -> anyhow::Result<String> {
    let (client, url, token) = connection().await?;
    ensure_workspace_from(&client, &url, &token, bucket, path).await
}
async fn ensure_workspace_from(
    client: &reqwest::Client,
    url: &str,
    token: &str,
    bucket: &str,
    path: &str,
) -> anyhow::Result<String> {
    let (base, node) = workspace_node(client, url, token, bucket).await?;
    let result: Value = client
        .post(format!("{base}/workspaces"))
        .bearer_auth(token)
        .json(&json!({"action":"create","node_id":node,"path":path}))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let id = result["workspace_id"]
        .as_str()
        .ok_or_else(|| anyhow::anyhow!("Kode returned no workspace identity"))?;
    result["workspaces"]
        .as_array()
        .and_then(|rows| rows.iter().find(|row| row["id"].as_str() == Some(id)))
        .and_then(|row| row["path"].as_str())
        .map(Into::into)
        .ok_or_else(|| anyhow::anyhow!("Kode returned no workspace directory"))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn workspace_mapping_keeps_accounts_and_ssh_ports_separate() {
        let hosts = json!({"hosts":[
            {"node_id":"alice-default","ssh_host":"alice@server.example","ssh_port":22},
            {"node_id":"alice-other","ssh_host":"alice@server.example","ssh_port":2200},
            {"node_id":"bob","ssh_host":"bob@server.example","ssh_port":22}
        ]});
        assert_eq!(
            mapped_workspace_node(&hosts, "alice@server.example", 2200),
            Some("alice-other")
        );
        assert_eq!(
            mapped_workspace_node(&hosts, "bob@server.example", 22),
            Some("bob")
        );
        assert_eq!(mapped_workspace_node(&hosts, "server.example", 22), None);
        assert_eq!(
            mapped_workspace_node(&hosts, "alice@server.example", 2222),
            None
        );
    }
    #[tokio::test]
    async fn gui_workspace_choices_and_registration_use_the_same_kode_catalog() {
        let root = tempfile::tempdir().unwrap();
        let token = "gui-workspace-test-secret-at-least-32-bytes";
        let ctx =
            kode_bridge::build_runtime_ctx(kode_core::config::Config::default(), token.into());
        let hub = kode_bridge::messaging::Hub::open(
            kode_bridge::messaging::Config {
                node_id: "gui-workspace-test".into(),
                database: root.path().join("data.sqlite"),
                peers: vec![],
            },
            &ctx,
        )
        .unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!(
            "http://{}/api/v1/messaging/workbench",
            listener.local_addr().unwrap()
        );
        let router = hub.router();
        let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let client = reqwest::Client::new();
        let url = format!("{base}/documents/session-index");
        client.post(format!("{base}/documents/workspaces")).bearer_auth(token).json(&json!({"expected_revision":0,"value":{"version":2,"tables":{"workspaces":{}},"global":{"initialized":true,"workspaceIds":[],"archivedSessionIds":[],"pinnedSessionIds":[]}}})).send().await.unwrap().error_for_status().unwrap();
        assert!(workspace_paths_from(&client, &url, token, "local")
            .await
            .unwrap()
            .is_empty());
        let project = root.path().join("project");
        tokio::fs::create_dir(&project).await.unwrap();
        let path = ensure_workspace_from(&client, &url, token, "local", project.to_str().unwrap())
            .await
            .unwrap();
        assert_eq!(
            workspace_paths_from(&client, &url, token, "local")
                .await
                .unwrap(),
            vec![path.clone()]
        );
        let rows: Value = client
            .get(format!("{base}/workspaces"))
            .bearer_auth(token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(rows["workspaces"][0]["path"], path);
        assert!(
            workspace_paths_from(&client, &url, token, "unknown-ssh-host")
                .await
                .is_err()
        );
        hub.shutdown();
        task.abort();
    }
}

#[cfg(test)]
mod opened_tabs_tests {
    use super::*;

    #[test]
    fn restore_skips_saved_sessions_that_are_no_longer_open() {
        let tab = |backend: &str, id: &str| json!({"backend_key":backend,"session_id":id,"endpoint_id":null});
        let remote = json!({"backend_key":"codex","session_id":"r1","endpoint_id":{"kind":"remote","id":"host.example"}});
        let rows = vec![
            tab("tclaude", "open"),
            tab("tclaude", "exited"),
            tab("codex", "open"),
            remote.clone(),
        ];
        let opened = vec![
            tab("tclaude", "open"),
            json!({"backend_key":"codex","session_id":"open","endpoint_id":{"kind":"local"}}),
            remote,
        ];
        let ids: Vec<_> = opened_tabs(&rows, Some(&opened), &HashSet::new())
            .iter()
            .map(|row| {
                row["session_id"].as_str().unwrap().to_string()
                    + "@"
                    + row["backend_key"].as_str().unwrap()
            })
            .collect();
        assert_eq!(ids, ["open@tclaude", "open@codex", "r1@codex"]);
        assert_eq!(opened_tabs(&rows, None, &HashSet::new()).len(), 4);
    }

    #[test]
    fn saving_keeps_what_the_view_opened_and_closed_since() {
        let tab = |id: &str, title: &str| json!({"backend_key":"codex","session_id":id,"endpoint_id":null,"title":title});
        let base = vec![
            tab("kept", "a"),
            tab("closed-there", "b"),
            tab("closed-here", "c"),
        ];
        // The view opened one and closed one; this side closed one and renamed one.
        let theirs = vec![
            tab("kept", "a"),
            tab("closed-here", "c"),
            tab("opened-there", "d"),
        ];
        let mine = vec![
            tab("kept", "renamed"),
            tab("closed-there", "b"),
            tab("opened-here", "e"),
        ];
        let merged = merge_open_tabs(Some(&base), &mine, &theirs);
        let ids: Vec<_> = merged
            .iter()
            .map(|row| row["session_id"].as_str().unwrap())
            .collect();
        assert_eq!(ids, ["kept", "opened-here", "opened-there"]);
        assert_eq!(merged[0]["title"], "renamed");
        // A tab this side changed survives a close on the other side.
        let merged = merge_open_tabs(
            Some(&base),
            &[tab("closed-there", "moved to a terminal")],
            &theirs,
        );
        assert!(merged.iter().any(|row| row["session_id"] == "closed-there"));
        // Unsaved tabs never collapse into each other.
        let blank = json!({"backend_key":"codex","session_id":null,"title":"x"});
        assert_eq!(
            merge_open_tabs(Some(&[]), &[blank.clone(), blank], &[]).len(),
            2
        );
    }

    #[test]
    fn restore_keeps_open_tabs_the_catalog_hides() {
        // dsh archived its copy of this thread, so the catalog leaves it out.
        let rows = vec![
            json!({"backend_key":"kimi","session_id":"k1","endpoint_id":null,"title":"catalog title"}),
        ];
        let opened = vec![
            json!({"backend_key":"tcodex","session_id":"t1","dsh_session_id":"archived-dsh","transport_kind":"pty","endpoint_id":null,"title":"open"}),
            json!({"backend_key":"kimi","session_id":"k1","endpoint_id":null,"title":"stale"}),
        ];
        let restored = opened_tabs(&rows, Some(&opened), &HashSet::from(["archived-dsh"]));
        assert_eq!(
            restored
                .iter()
                .map(|row| row["session_id"].as_str().unwrap())
                .collect::<Vec<_>>(),
            ["t1", "k1"]
        );
        assert_eq!(restored[1]["title"], "catalog title");
    }

    #[tokio::test]
    async fn cold_restore_excludes_archived_runtime_tabs_from_a_stale_open_snapshot() {
        let root = tempfile::tempdir().unwrap();
        let token = "gui-archive-test-secret-at-least-32-bytes";
        let ctx = kode_bridge::build_runtime_ctx(Default::default(), token.into());
        let hub = kode_bridge::messaging::Hub::open(
            kode_bridge::messaging::Config {
                node_id: "gui-archive-test".into(),
                database: root.path().join("data.sqlite"),
                peers: vec![],
            },
            &ctx,
        )
        .unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!(
            "http://{}/api/v1/messaging/workbench/documents",
            listener.local_addr().unwrap()
        );
        let router = hub.router();
        let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let client = reqwest::Client::new();
        let url = format!("{base}/session-index");
        let mut tabs = Vec::new();
        let mut archived_ids = Vec::new();
        let mut expected = Vec::new();
        for i in 0..105 {
            let session_id = format!("thread-{i}");
            let mut tab = json!({"backend_key":"codex","session_id":session_id,
                "title":session_id,"cwd":root.path(),"transport_kind":"runtime"});
            if i < 26 {
                let archive_id = if i % 2 == 0 {
                    let dsh_id = format!("dsh-{i}");
                    tab["dsh_session_id"] = json!(dsh_id);
                    dsh_id
                } else {
                    session_id.clone()
                };
                archived_ids.push(archive_id);
            } else {
                if i == 26 {
                    tab["transport_kind"] = json!("pty");
                    tab["dsh_session_id"] = json!("dsh-0");
                } else if i == 27 {
                    tab["endpoint_id"] = json!({"kind":"remote","id":"peer"});
                    tab["dsh_session_id"] = json!("dsh-0");
                }
                expected.push(session_id);
            }
            tabs.push(tab);
        }
        client.post(&url).bearer_auth(token)
            .json(&json!({"expected_revision":0,"value":{"gui":{"tabs":tabs}}}))
            .send().await.unwrap().error_for_status().unwrap();
        let workspaces_url = format!("{base}/workspaces");
        let workspaces = read_tab_source(&client, &workspaces_url, token).await.unwrap();
        let mut value = workspaces["value"].clone();
        value["global"]["archivedSessionIds"] = json!(archived_ids);
        let saved: Value = client.post(&workspaces_url).bearer_auth(token)
            .json(&json!({"expected_revision":workspaces["revision"],"value":value}))
            .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();

        let persisted = read_tab_source(&client, &url, token).await.unwrap();
        assert_eq!(persisted["value"]["gui"]["tabs"].as_array().unwrap().len(), 105);
        let mut fallback = PersistedState::default();
        load_tabs_from(&client, &url, token, &mut fallback).await;
        let restored: Vec<_> = fallback
            .tabs
            .iter()
            .map(|tab| tab.session_id.clone().unwrap())
            .collect();
        assert_eq!(restored, expected);

        value["global"]["archivedSessionIds"] = json!([]);
        client.post(&workspaces_url).bearer_auth(token)
            .json(&json!({"expected_revision":saved["revision"],"value":value}))
            .send().await.unwrap().error_for_status().unwrap();
        load_tabs_from(&client, &url, token, &mut fallback).await;
        assert_eq!(fallback.tabs.len(), 105);
        assert_eq!(fallback.tabs[0].session_id.as_deref(), Some("thread-0"));
        hub.shutdown();
        task.abort();
    }
}

#[cfg(test)]
mod replacement_tests {
    use super::*;

    #[test]
    fn only_services_from_older_builds_are_replaced() {
        let own = std::env::current_exe().unwrap();
        let (_, built) = kode_bridge::messaging::server_binary();
        let built = built.unwrap();
        let other = |at: u64| json!({"pid":1,"executable":"/other/kode-gui","built_at":at});
        assert!(replace_running_service(&other(built - 1), &own));
        assert!(!replace_running_service(&other(built + 1), &own));
        // Reinstalled over the same path: the older build's service yields,
        // the same build (equal timestamps) keeps running.
        assert!(replace_running_service(
            &json!({"pid":1,"executable":own,"built_at":built - 1}),
            &own
        ));
        assert!(!replace_running_service(
            &json!({"pid":1,"executable":own,"built_at":built}),
            &own
        ));
        assert!(!replace_running_service(&json!({"node_id":"n"}), &own));
    }
}

#[cfg(test)]
mod recovery_tests {
    use super::*;

    fn doc(port: u16, owner: Option<&str>) -> Connection {
        Connection {
            url: format!("http://127.0.0.1:{port}"),
            token_file: "admin.token".into(),
            server_command: Some("/Applications/kode.app/Contents/MacOS/kode-gui".into()),
            server_config: Some("workbench-server.json".into()),
            server_args: vec!["--kode-workbench-server".into()],
            owner: owner.map(str::to_owned),
        }
    }

    /// A port answering without workbench routes is not a workbench. This is
    /// exactly what a stale document finds once a dead host's port is reused.
    #[test]
    fn only_missing_route_statuses_mean_someone_else_holds_the_port() {
        for status in [404, 405, 501] {
            assert!(
                foreign_listener(reqwest::StatusCode::from_u16(status).unwrap()),
                "{status}"
            );
        }
        // A workbench that is simply unhealthy, or that rejects our token, is
        // still a workbench: surface it instead of stealing its port.
        for status in [200, 401, 403, 500, 502, 503] {
            assert!(
                !foreign_listener(reqwest::StatusCode::from_u16(status).unwrap()),
                "{status}"
            );
        }
    }

    /// The desktop owns a document it created, but never one `kode headless`
    /// published: that host is joined, not replaced.
    #[test]
    fn headless_documents_are_not_desktop_owned() {
        let managed = doc(47870, None);
        assert!(managed.server_args == ["--kode-workbench-server"] && managed.owner.is_none());
        let joined = doc(47870, Some("headless"));
        assert!(!(joined.server_args == ["--kode-workbench-server"] && joined.owner.is_none()));
    }

    /// Reseating keeps the token file and service config — they carry the
    /// workbench identity and store — and only moves the origin.
    #[tokio::test]
    async fn reseat_moves_a_stale_document_to_a_free_desktop_origin() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("workbench-connection.json");
        let mut config = doc(47870, Some("headless"));
        let own = std::env::current_exe().unwrap();

        reseat(&path, &mut config, &own).await.unwrap();

        let written: Connection = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_ne!(written.url, "http://127.0.0.1:47870");
        assert!(written.url.starts_with("http://127.0.0.1:"));
        validate_origin(&written.url).unwrap();
        assert_eq!(written.server_command.as_deref(), Some(own.as_path()));
        assert_eq!(written.server_args, ["--kode-workbench-server"]);
        assert!(
            written.owner.is_none(),
            "the desktop owns the document it reseated"
        );
        assert_eq!(written.token_file, config.token_file);
        assert_eq!(written.server_config, config.server_config);
    }

    /// A document missing while its identity files survive (a finished headless
    /// run) keeps the existing token and node identity.
    #[tokio::test]
    async fn a_recreated_document_reuses_the_workbench_identity() {
        let root = tempfile::tempdir().unwrap();
        let token = "existing-administrator-token-0123456789";
        let server = json!({"node_id":"local-kept","database":"workbench.sqlite","peers":[]});
        std::fs::write(root.path().join("workbench-admin.token"), token).unwrap();
        std::fs::write(
            root.path().join("workbench-server.json"),
            server.to_string(),
        )
        .unwrap();

        let path = root.path().join("workbench-connection.json");
        let created = create_document(&path).await.unwrap();

        assert_eq!(std::fs::read_to_string(&created.token_file).unwrap(), token);
        let kept: Value = serde_json::from_slice(
            &std::fs::read(created.server_config.as_ref().unwrap()).unwrap(),
        )
        .unwrap();
        assert_eq!(kept["node_id"], "local-kept");
        validate_origin(&created.url).unwrap();
    }
}

#[cfg(test)]
mod connection_path_tests {
    use super::resolve_connection_path;

    #[test]
    fn empty_connection_override_uses_default_path() {
        assert_eq!(
            resolve_connection_path(Some("".into())).unwrap(),
            resolve_connection_path(None).unwrap()
        );
    }
}
