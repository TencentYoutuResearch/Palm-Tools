//! Shared workbench service discovery and SSH pairing for GUI and DSH installers.
//! The published connection owns the backend lifetime independently of either frontend.
use anyhow::{bail, Context, Result};
use fs2::FileExt;
use kode_core::process::HideConsole;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::Duration,
};

#[derive(Clone, Deserialize, Serialize)]
pub struct Connection {
    pub url: String,
    pub token_file: PathBuf,
    pub server_command: Option<PathBuf>,
    pub server_config: Option<PathBuf>,
    #[serde(default)]
    pub server_args: Vec<String>,
    /// Who published this document. Absent means the desktop's own workbench
    /// service, which the desktop may replace or re-point at will; `"headless"`
    /// marks a `kode headless` process. Frontends can attach to it or adopt it
    /// through an explicit upgrade after its terminals have closed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner: Option<String>,
}
impl Connection {
    fn address(&self) -> Result<String> {
        let url = reqwest::Url::parse(&self.url)?;
        if url.scheme() != "http"
            || !matches!(
                url.host_str(),
                Some("127.0.0.1" | "localhost" | "[::1]" | "::1")
            )
            || !url.username().is_empty()
            || url.password().is_some()
            || url.path() != "/"
            || url.query().is_some()
            || url.fragment().is_some()
        {
            bail!("shared workbench must use a loopback HTTP origin")
        }
        Ok(format!(
            "{}:{}",
            url.host_str().unwrap(),
            url.port().unwrap_or(80)
        ))
    }
    async fn request(
        &self,
        client: &reqwest::Client,
        path: &str,
        body: Option<Value>,
    ) -> Result<Value> {
        self.api_request(client, &format!("/api/v1/messaging/{path}"), body)
            .await
    }
    async fn api_request(
        &self,
        client: &reqwest::Client,
        path: &str,
        body: Option<Value>,
    ) -> Result<Value> {
        self.address()?;
        let token = tokio::fs::read_to_string(&self.token_file).await?;
        if token.trim().len() < 32 {
            bail!("invalid shared workbench administrator token")
        }
        let url = format!("{}{path}", self.url.trim_end_matches('/'));
        let request = match body {
            Some(body) => client.post(url).json(&body),
            None => client.get(url),
        };
        Ok(request
            .bearer_auth(token.trim())
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?)
    }
}
fn read_optional<T: serde::de::DeserializeOwned>(path: &Path) -> Result<Option<T>> {
    match std::fs::read(path) {
        Ok(bytes) => Ok(Some(serde_json::from_slice(&bytes).with_context(|| {
            format!("invalid workbench metadata: {}", path.display())
        })?)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}
fn save(path: &Path, bytes: &[u8]) -> Result<()> {
    use std::io::Write;
    let temporary = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let result = (|| {
        let mut file = options.open(&temporary)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(&temporary, path)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(temporary);
    }
    result
}
fn stable_binary(root: &Path, source: &Path, replace: bool) -> Result<PathBuf> {
    let binary = root.join(format!("bin/kode{}", std::env::consts::EXE_SUFFIX));
    std::fs::create_dir_all(binary.parent().unwrap())?;
    if binary.exists() && (!replace || source == binary) {
        return Ok(binary);
    }
    let temporary = binary.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    std::fs::copy(source, &temporary)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&temporary, std::fs::Permissions::from_mode(0o700))?;
    }
    std::fs::rename(temporary, &binary)?;
    Ok(binary)
}

#[cfg(target_os = "linux")]
fn runs_same_binary(node: &Value, source: &Path) -> bool {
    use sha2::{Digest, Sha256};
    fn fingerprint(path: &Path) -> std::io::Result<sha2::digest::Output<Sha256>> {
        let mut hash = Sha256::new();
        std::io::copy(&mut std::fs::File::open(path)?, &mut hash)?;
        Ok(hash.finalize())
    }
    let Some(pid) = node["pid"].as_u64().filter(|pid| *pid > 1) else {
        return false;
    };
    // Uploading the same archive via a second frontend can reset its mtime.
    // /proc refers to the running image even if its on-disk path was replaced.
    fingerprint(Path::new(&format!("/proc/{pid}/exe")))
        .ok()
        .zip(fingerprint(source).ok())
        .is_some_and(|(running, supplied)| running == supplied)
}

/// Reuse the canonical service, or adopt the legacy DSH service with its exact
/// database and node identity. Only an absent installation gets a new database.
async fn ensure(
    connection_file: &Path,
    legacy_deployment: &Path,
    executable: &Path,
    upgrade: bool,
) -> Result<(Connection, Value, std::fs::File)> {
    let root = connection_file
        .parent()
        .context("workbench connection needs a directory")?;
    std::fs::create_dir_all(root)?;
    let lock_path = root.join("workbench-bootstrap.lock");
    let lock = tokio::task::spawn_blocking(move || -> Result<std::fs::File> {
        let mut options = std::fs::OpenOptions::new();
        options.create(true).read(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let file = options.open(lock_path)?;
        file.lock_exclusive()?;
        Ok(file)
    })
    .await??;
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(3))
        .redirect(reqwest::redirect::Policy::none())
        .build()?;
    if let Some(mut connection) = read_optional::<Connection>(connection_file)? {
        let mut node = start_or_connect(&client, &connection).await?;
        if let Some(legacy) = read_optional::<Value>(legacy_deployment)? {
            if legacy["nodeId"].is_string() && legacy["nodeId"] != node["node_id"] {
                bail!("existing DSH and shared Kode backends have different identities; consolidate their saved data before switching")
            }
        }
        if upgrade {
            node = upgrade_service(
                &client,
                &mut connection,
                &node,
                connection_file,
                legacy_deployment,
                executable,
            )
            .await?;
        }
        return Ok((connection, node, lock));
    }
    if let Some(legacy) = read_optional::<Value>(legacy_deployment)? {
        let data = legacy_deployment.parent().unwrap().join("state");
        let release = legacy["release"]
            .as_str()
            .context("legacy DSH backend release is missing")?;
        let port = legacy["backendPort"]
            .as_u64()
            .filter(|port| *port > 0 && *port <= 65535)
            .context("legacy DSH backend port is invalid")?;
        let mut connection = Connection {
            url: format!("http://127.0.0.1:{port}"),
            token_file: data.join("admin.token"),
            server_config: Some(data.join("backend.json")),
            server_command: Some(Path::new(release).join(format!(
                "bin/kode-session-server{}",
                std::env::consts::EXE_SUFFIX
            ))),
            server_args: vec![],
            owner: None,
        };
        // Verify the existing identity before publishing its connection. Keep its
        // binary outside release cleanup so either frontend can restart it later.
        let mut node = start_or_connect(&client, &connection).await?;
        if node["node_id"] != legacy["nodeId"] {
            bail!("legacy DSH backend identity changed")
        }
        connection.server_command = Some(stable_binary(root, executable, false)?);
        connection.server_args = vec!["--kode-workbench-server".into()];
        save(connection_file, &serde_json::to_vec(&connection)?)?;
        if upgrade {
            node = upgrade_service(
                &client,
                &mut connection,
                &node,
                connection_file,
                legacy_deployment,
                executable,
            )
            .await?;
        }
        return Ok((connection, node, lock));
    }
    let server_config = root.join("workbench-server.json");
    let token_file = root.join("workbench-admin.token");
    if !server_config.exists() {
        save(
            &server_config,
            &serde_json::to_vec(
                &json!({"node_id":format!("ssh-{}",uuid::Uuid::new_v4().simple()),"database":root.join("workbench.sqlite"),"peers":[]}),
            )?,
        )?;
    }
    if !token_file.exists() {
        save(
            &token_file,
            format!(
                "{}{}",
                uuid::Uuid::new_v4().simple(),
                uuid::Uuid::new_v4().simple()
            )
            .as_bytes(),
        )?;
    }
    let socket = std::net::TcpListener::bind("127.0.0.1:0")?;
    let port = socket.local_addr()?.port();
    drop(socket);
    let connection = Connection {
        url: format!("http://127.0.0.1:{port}"),
        token_file,
        server_config: Some(server_config),
        server_command: Some(stable_binary(root, executable, false)?),
        server_args: vec!["--kode-workbench-server".into()],
        owner: None,
    };
    save(connection_file, &serde_json::to_vec(&connection)?)?;
    let node = start_or_connect(&client, &connection).await?;
    Ok((connection, node, lock))
}
async fn upgrade_service(
    client: &reqwest::Client,
    connection: &mut Connection,
    node: &Value,
    connection_file: &Path,
    legacy_deployment: &Path,
    executable: &Path,
) -> Result<Value> {
    let (_, built_at) = super::server_binary();
    // Copying a previously built binary can give it a newer mtime. It still
    // needs replacement if it cannot participate in the requested pairing.
    if node["agent_configuration_authority"] == true
        && node["built_at"]
            .as_u64()
            .zip(built_at)
            .is_some_and(|(running, supplied)| running >= supplied)
    {
        return Ok(node.clone());
    }
    #[cfg(target_os = "linux")]
    if node["agent_configuration_authority"] == true && runs_same_binary(node, executable) {
        return Ok(node.clone());
    }
    match connection
        .api_request(client, "/api/v1/sessions", None)
        .await
    {
        Ok(sessions) => {
            if sessions["sessions"]
                .as_array()
                .context("invalid shared Kode session list")?
                .iter()
                .any(|row| {
                    !row["runtime_saved"].as_bool().unwrap_or(false)
                        && row["status"] != "exited"
                        && matches!(row["transport_kind"].as_str(), Some("pty" | "acp"))
                        && row["id"].is_u64()
                        && !matches!(row["runtime"].as_str(), Some("dsh" | "gui"))
                })
            {
                bail!("The shared Kode backend has active terminal sessions. Close them before upgrading.");
            }
        }
        // The messaging-only daemon predates the terminal API and cannot own PTYs.
        Err(error)
            if node["agent_configuration_authority"] != true
                && error
                    .downcast_ref::<reqwest::Error>()
                    .and_then(reqwest::Error::status)
                    == Some(reqwest::StatusCode::NOT_FOUND) => {}
        Err(error) => return Err(error),
    }
    let legacy = read_optional::<Value>(legacy_deployment)?;
    let pid = node["pid"]
        .as_u64()
        .or_else(|| {
            legacy
                .as_ref()
                .and_then(|legacy| legacy["backendPid"].as_u64())
        })
        .and_then(|pid| u32::try_from(pid).ok())
        .filter(|pid| *pid > 1)
        .context("existing Kode service has no verifiable process identity")?;
    let config = connection
        .server_config
        .as_ref()
        .context("shared Kode configuration missing")?;
    let from_headless = connection.owner.as_deref() == Some("headless");
    let process_id = sysinfo::Pid::from_u32(pid);
    let mut system = sysinfo::System::new();
    // Older bridges do not list their plain shells in /sessions. A local PTY
    // has a direct child. If another command is also active, let it finish.
    // On Linux sysinfo also reports the service's own threads as children.
    system.refresh_processes_specifics(
        sysinfo::ProcessesToUpdate::All,
        true,
        sysinfo::ProcessRefreshKind::nothing(),
    );
    if system.processes().values().any(|child| {
        child.parent() == Some(process_id)
            && child.thread_kind().is_none()
            && child.status() != sysinfo::ProcessStatus::Zombie
    }) {
        bail!("The shared Kode backend has active terminal sessions or commands. Close them before upgrading.");
    }
    system.refresh_processes_specifics(
        sysinfo::ProcessesToUpdate::Some(&[process_id]),
        true,
        sysinfo::ProcessRefreshKind::nothing()
            .with_cmd(sysinfo::UpdateKind::Always)
            .with_exe(sysinfo::UpdateKind::Always),
    );
    let process = system
        .process(process_id)
        .context("existing Kode process is unavailable")?;
    let args = process.cmd();
    let has_argument = |flag: &str, path: &Path| {
        args.windows(2)
            .any(|pair| pair[0] == flag && pair[1] == path.as_os_str())
    };
    let verified = if from_headless {
        // Headless publishes the authenticated connection but reads these
        // files from its lease; they are not part of its command line.
        args.get(1).is_some_and(|argument| argument == "headless")
            && process
                .exe()
                .zip(node["executable"].as_str())
                .is_some_and(|(actual, reported)| {
                    actual == Path::new(reported)
                        || actual
                            .canonicalize()
                            .ok()
                            .zip(Path::new(reported).canonicalize().ok())
                            .is_some_and(|(actual, reported)| actual == reported)
                })
    } else {
        has_argument("--config", config) && has_argument("--token-file", &connection.token_file)
    };
    if !verified {
        bail!("existing Kode process does not match its service configuration")
    }
    let mut replacement = connection.clone();
    replacement.server_command = Some(stable_binary(
        connection_file.parent().unwrap(),
        executable,
        true,
    )?);
    replacement.server_args = vec!["--kode-workbench-server".into()];
    if from_headless
        || connection
            .server_args
            .iter()
            .any(|arg| arg == "--accept-legacy-bridge-token")
    {
        replacement
            .server_args
            .push("--accept-legacy-bridge-token".into());
    }
    replacement.owner = None;
    if !process
        .kill_with(sysinfo::Signal::Interrupt)
        .unwrap_or_else(|| process.kill())
    {
        bail!("cannot stop the previous Kode service for upgrade")
    }
    for _ in 0..100 {
        system.refresh_processes_specifics(
            sysinfo::ProcessesToUpdate::Some(&[process_id]),
            true,
            sysinfo::ProcessRefreshKind::nothing(),
        );
        let exited = system
            .process(process_id)
            .is_none_or(|p| p.status() == sysinfo::ProcessStatus::Zombie);
        if exited && connection.request(client, "node", None).await.is_err() {
            // A headless lease restores (or removes) its document on exit.
            // Publish the persistent service only after the lease is gone.
            save(connection_file, &serde_json::to_vec(&replacement)?)?;
            let restarted = start_or_connect(client, &replacement).await?;
            if restarted["node_id"] != node["node_id"] {
                bail!("upgraded Kode service changed node identity")
            }
            *connection = replacement;
            return Ok(restarted);
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    bail!("previous Kode service did not finish shutdown")
}

/// `CreateProcessW` hands every inheritable handle in this process to the child.
/// The shared service outlives this bootstrap, so the caller's stdout/stderr
/// pipe write ends must not be duplicated into it: the caller (`Command::output`,
/// Node's `child_process`) would then never observe EOF and wait forever.
#[cfg(windows)]
fn seal_stdio_inheritance() {
    use windows_sys::Win32::Foundation::{
        GetHandleInformation, SetHandleInformation, HANDLE_FLAG_INHERIT, INVALID_HANDLE_VALUE,
    };
    use windows_sys::Win32::System::Console::{
        GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE,
    };
    for std in [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE] {
        let handle = unsafe { GetStdHandle(std) };
        if handle.is_null() || handle == INVALID_HANDLE_VALUE {
            continue;
        }
        let mut flags = 0u32;
        if unsafe { GetHandleInformation(handle, &mut flags) } == 0
            || flags & HANDLE_FLAG_INHERIT == 0
        {
            continue;
        }
        unsafe {
            SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 0);
        }
    }
}

async fn start_or_connect(client: &reqwest::Client, connection: &Connection) -> Result<Value> {
    let address = connection.address()?;
    match connection.request(client, "node", None).await {
        Ok(node) => {
            if node["managed_peers"] != true {
                bail!("update the existing Kode backend to support SSH pairing")
            };
            return Ok(node);
        }
        Err(error) => {
            if !error
                .downcast_ref::<reqwest::Error>()
                .is_some_and(|error| error.is_connect())
            {
                return Err(error);
            }
        }
    }
    // An occupied origin must never cause another backend/database to be created.
    drop(std::net::TcpListener::bind(&address).context("shared workbench origin is occupied")?);
    let executable = connection
        .server_command
        .as_ref()
        .context("shared Kode service has no restart command")?;
    let config = connection
        .server_config
        .as_ref()
        .context("shared Kode service has no configuration file")?;
    #[cfg(windows)]
    seal_stdio_inheritance();
    // Pin the memory root for the unified service. The legacy systemd unit
    // set KODE_MEMORY_ROOT explicitly; without it the vault would silently
    // move to ~/.kode-memory while the agents' MCP config still points at the
    // old root.
    let memory_root = std::env::var_os("KODE_MEMORY_ROOT")
        .map(PathBuf::from)
        .unwrap_or_else(|| dirs::home_dir().unwrap_or_default().join(".kode-memory"));
    std::fs::create_dir_all(&memory_root)?;
    let mut command = Command::new(executable).hide_console();
    // Installers run from staging directories that are removed afterwards.
    // Keep the service in a persistent directory so its CLI probes can run.
    if executable.is_absolute() && config.is_absolute() && connection.token_file.is_absolute() {
        if let Some(directory) = config.parent() {
            command.current_dir(directory);
        }
    }
    command
        .env("KODE_MEMORY_ROOT", &memory_root)
        .args(&connection.server_args)
        .args(["--config"])
        .arg(config)
        .arg("--token-file")
        .arg(&connection.token_file)
        .args(["--bind", &address])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        unsafe {
            command.pre_exec(|| {
                if libc::setsid() < 0 {
                    return Err(std::io::Error::last_os_error());
                };
                Ok(())
            });
        }
    }
    let mut child = command
        .spawn()
        .context("cannot start the shared Kode workbench")?;
    for _ in 0..100 {
        if child.try_wait()?.is_some() {
            bail!("shared Kode workbench exited during startup")
        }
        if let Ok(node) = connection.request(client, "node", None).await {
            if node["managed_peers"] == true {
                return Ok(node);
            }
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let _ = child.kill();
    let _ = child.wait();
    bail!("shared Kode workbench startup timed out")
}

fn connection_override(value: Option<std::ffi::OsString>) -> Option<PathBuf> {
    value.filter(|v| !v.is_empty()).map(PathBuf::from)
}

#[cfg(test)]
#[test]
fn empty_connection_override_is_ignored() {
    assert_eq!(connection_override(Some("".into())), None);
    assert_eq!(
        connection_override(Some("connection.json".into())),
        Some(PathBuf::from("connection.json"))
    );
}

pub async fn run(mut args: impl Iterator<Item = String>) -> Result<()> {
    let mut connection_file = connection_override(std::env::var_os("KODE_WORKBENCH_CONNECTION"));
    let mut legacy = dirs::home_dir()
        .context("home directory unavailable")?
        .join(".local/share/kode/dsh-host/deployment.json");
    let mut upgrade = false;
    let mut use_agent_authority = false;
    let mut report_admin_token = false;
    let mut local_node = None;
    let mut link_token = None;
    while let Some(argument) = args.next() {
        if argument == "--upgrade" {
            upgrade = true;
            continue;
        }
        if argument == "--agent-authority" {
            use_agent_authority = true;
            continue;
        }
        if argument == "--report-admin-token" {
            report_admin_token = true;
            continue;
        }
        let value = args.next().context("bootstrap argument requires a value")?;
        match argument.as_str() {
            "--connection-file" => {
                // Keep the environment's explicit path ahead of a fallback arg.
                if connection_file.is_none() {
                    connection_file = Some(PathBuf::from(value));
                }
            }
            "--legacy-deployment" => legacy = PathBuf::from(value),
            "--local-node" => local_node = Some(value),
            "--link-token" => link_token = Some(value),
            _ => bail!("unknown bootstrap argument"),
        }
    }
    let connection_file = connection_file
        .or_else(|| dirs::config_dir().map(|root| root.join("kode/workbench-connection.json")))
        .context("configuration directory unavailable")?;
    let local_node = local_node.context("--local-node is required")?;
    let supplied = link_token.context("--link-token is required")?;
    if !super::model::valid_id(&local_node) || supplied.len() < 32 {
        bail!("invalid workbench peer identity or token")
    }
    let (connection, node, _lock) = ensure(
        &connection_file,
        &legacy,
        &std::env::current_exe()?,
        upgrade,
    )
    .await?;
    if node["node_id"] == local_node {
        bail!("cannot pair a workbench with itself")
    }
    if use_agent_authority {
        anyhow::ensure!(
            node["agent_configuration_authority"] == true,
            "update the remote Kode backend to use the controlling node’s Agent settings"
        );
    }
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(4))
        .redirect(reqwest::redirect::Policy::none())
        .build()?;
    let peers = match connection.request(&client, "workbench/peers", None).await {
        Ok(document) => serde_json::from_value::<Vec<super::Peer>>(document["peers"].clone())?,
        Err(error)
            if error
                .downcast_ref::<reqwest::Error>()
                .and_then(|error| error.status())
                .is_some_and(|status| {
                    status == reqwest::StatusCode::NOT_FOUND
                        || status == reqwest::StatusCode::METHOD_NOT_ALLOWED
                }) =>
        {
            // Older daemons expose only POST /peers. Read their persisted peer
            // settings without opening a second writable store or restarting them.
            use rusqlite::OptionalExtension;
            let config_path = connection
                .server_config
                .as_ref()
                .context("existing peer configuration unavailable")?;
            let config: super::Config = serde_json::from_slice(&std::fs::read(config_path)?)?;
            let database = rusqlite::Connection::open_with_flags(
                &config.database,
                rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
            )?;
            let document: Option<String> = database
                .query_row(
                    "SELECT value FROM workbench_documents WHERE key='managed-peers'",
                    [],
                    |row| row.get(0),
                )
                .optional()?;
            let mut peers = config.peers;
            if let Some(document) = document {
                peers.extend(serde_json::from_str::<Vec<super::Peer>>(&document)?);
            }
            peers
        }
        Err(error) => return Err(error),
    };
    let existing = peers.iter().find(|peer| peer.node_id == local_node);
    let token = existing
        .map(|peer| peer.link_token.as_str())
        .unwrap_or(&supplied)
        .to_owned();
    if existing.is_none() {
        connection
            .request(
                &client,
                "workbench/peers",
                Some(json!({
                    "node_id":local_node,"link_token":token,"url":null,"ssh":null
                })),
            )
            .await?;
    }
    if use_agent_authority {
        connection
            .request(
                &client,
                "workbench/agent-authority",
                Some(json!({"node_id":local_node})),
            )
            .await?;
    }
    let port = reqwest::Url::parse(&connection.url)?
        .port_or_known_default()
        .context("shared backend port missing")?;
    let mut response = json!({"connection_file":connection_file,"node_id":node["node_id"],"remote_port":port,"link_token":token});
    if report_admin_token {
        let admin_token = std::fs::read_to_string(&connection.token_file)?;
        response["admin_token"] = json!(admin_token.trim());
    }
    println!("{response}");
    Ok(())
}
