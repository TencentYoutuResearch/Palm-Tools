//! Shared host discovery across desktop `--kode-workbench-server`, standalone
//! `kode-session-server`, `kode headless`, `dsh`, and `kode` CLI.

use crate::messaging::{self, bootstrap::Connection};
use anyhow::{bail, Context, Result};
use serde_json::{json, Value};
use std::{
    net::SocketAddr,
    path::{Path, PathBuf},
    time::Duration,
};

/// Canonical path to `workbench-connection.json`, shared by Kode Desktop, `dsh`,
/// `kode headless`, and `kode` CLI. Setting `KODE_WORKBENCH_CONNECTION=""`
/// explicitly disables shared workbench discovery (useful in isolated tests).
pub fn workbench_connection_path() -> Option<PathBuf> {
    if let Some(raw) = std::env::var_os("KODE_WORKBENCH_CONNECTION") {
        if raw.is_empty() {
            return None;
        }
        return Some(PathBuf::from(raw));
    }
    dirs::config_dir().map(|dir| dir.join("kode/workbench-connection.json"))
}

/// Canonical path to GUI `state.json` (`session_view`, `config_path`, etc.).
pub fn gui_state_path() -> Option<PathBuf> {
    if let Some(raw) = std::env::var_os("KODE_GUI_STATE_PATH") {
        if raw.is_empty() {
            return None;
        }
        return Some(PathBuf::from(raw));
    }
    dirs::config_dir().map(|dir| dir.join("kode/state.json"))
}

/// Read the user's preferred session mode (`"view"` for DSH or `"tui"` for PTY).
/// Defaults to `"tui"` when `state.json` is absent or specifies another value.
pub fn preferred_session_view() -> &'static str {
    let Some(path) = gui_state_path() else {
        return "tui";
    };
    let Ok(bytes) = std::fs::read(path) else {
        return "tui";
    };
    let Ok(state) = serde_json::from_slice::<Value>(&bytes) else {
        return "tui";
    };
    match state["session_view"].as_str() {
        Some("view" | "dsh") => "view",
        _ => "tui",
    }
}

pub fn validate_loopback_origin(raw: &str) -> Result<String> {
    let url = reqwest::Url::parse(raw)?;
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
    Ok(raw.trim_end_matches('/').to_owned())
}

pub fn read_connection_with_token(path: &Path) -> Result<Option<(String, String, Connection)>> {
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(err.into()),
    };
    let conn: Connection = serde_json::from_slice(&bytes)
        .with_context(|| format!("invalid workbench metadata: {}", path.display()))?;
    let origin = validate_loopback_origin(&conn.url)?;
    let token = std::fs::read_to_string(&conn.token_file)
        .with_context(|| format!("cannot read workbench token: {}", conn.token_file.display()))?
        .trim()
        .to_owned();
    if token.len() < 32 {
        bail!("shared workbench administrator token must contain at least 32 bytes");
    }
    Ok(Some((origin, token, conn)))
}

fn probe_client() -> Result<reqwest::Client> {
    Ok(reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_millis(800))
        .timeout(Duration::from_millis(1500))
        .build()?)
}

/// Discover a live shared workbench service that exposes the unified `/api/v1/*`
/// bridge surface. Returns `(origin_url, admin_bearer_token)` when reachable.
pub async fn discover_workbench_bridge() -> Option<(String, String)> {
    let path = workbench_connection_path()?;
    let (origin, token, _) = read_connection_with_token(&path).ok()??;
    let client = probe_client().ok()?;
    let resp = client
        .get(format!("{origin}/api/v1/host/status"))
        .bearer_auth(&token)
        .send()
        .await
        .ok()?;
    if resp.status().is_success() {
        Some((origin, token))
    } else {
        None
    }
}

/// Probe whether any shared workbench daemon (`--kode-workbench-server` or
/// `kode-session-server`) is already alive on loopback.
pub async fn probe_running_workbench() -> Option<(String, String, Value)> {
    let path = workbench_connection_path()?;
    let (origin, token, _) = read_connection_with_token(&path).ok()??;
    let client = probe_client().ok()?;
    let resp = client
        .get(format!("{origin}/api/v1/messaging/node"))
        .bearer_auth(&token)
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let node = resp.json::<Value>().await.ok()?;
    Some((origin, token, node))
}

/// Manages `workbench-connection.json` + `workbench-server.json` while
/// `kode headless` runs on a machine without an existing desktop workbench
/// daemon, allowing standalone `dsh` and `kode` CLI to auto-discover it.
///
/// The published document names this process's bridge as the workbench origin,
/// so it must not outlive the process: a later frontend would connect to a dead
/// port, or to whatever else took that port over. `Drop` restores the document
/// that was there before, removes one it created, and leaves a document another
/// frontend rewrote in the meantime (a reseat) alone.
pub struct HeadlessWorkbenchLease {
    connection_path: PathBuf,
    published_url: String,
    previous_bytes: Option<Vec<u8>>,
}

impl HeadlessWorkbenchLease {
    pub fn prepare(
        default_node_id: &str,
    ) -> Result<
        Option<(
            messaging::Config,
            String,
            Option<Connection>,
            PathBuf,
            Option<Vec<u8>>,
        )>,
    > {
        let Some(connection_path) = workbench_connection_path() else {
            return Ok(None);
        };
        Self::prepare_at(connection_path, default_node_id).map(Some)
    }

    fn prepare_at(
        connection_path: PathBuf,
        default_node_id: &str,
    ) -> Result<(
        messaging::Config,
        String,
        Option<Connection>,
        PathBuf,
        Option<Vec<u8>>,
    )> {
        let root = connection_path
            .parent()
            .context("workbench connection path has no parent directory")?;
        std::fs::create_dir_all(root)?;

        let previous_bytes = match std::fs::read(&connection_path) {
            Ok(bytes) => Some(bytes),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
            Err(err) => return Err(err.into()),
        };
        let existing_conn: Option<Connection> = previous_bytes
            .as_deref()
            .and_then(|bytes| serde_json::from_slice(bytes).ok());

        let token_path = existing_conn
            .as_ref()
            .map(|c| c.token_file.clone())
            .unwrap_or_else(|| root.join("workbench-admin.token"));
        let admin_token = read_or_create_admin_token(&token_path)?;

        let config_path = existing_conn
            .as_ref()
            .and_then(|c| c.server_config.clone())
            .unwrap_or_else(|| root.join("workbench-server.json"));
        let config = if config_path.exists() {
            serde_json::from_slice(&std::fs::read(&config_path)?)?
        } else {
            let cfg = messaging::Config {
                node_id: default_node_id.to_owned(),
                database: root.join("workbench.sqlite"),
                peers: Vec::new(),
            };
            write_private_atomic(&config_path, &serde_json::to_vec_pretty(&cfg)?)?;
            cfg
        };

        Ok((
            config,
            admin_token,
            existing_conn,
            connection_path,
            previous_bytes,
        ))
    }

    pub fn publish(
        actual: SocketAddr,
        existing_conn: Option<Connection>,
        connection_path: PathBuf,
        previous_bytes: Option<Vec<u8>>,
    ) -> Result<Option<Self>> {
        if !actual.ip().is_loopback() && !actual.ip().is_unspecified() {
            return Ok(None);
        }
        let root = connection_path
            .parent()
            .context("workbench connection path has no parent directory")?;
        let published_url = format!("http://127.0.0.1:{}", actual.port());
        let (server_command, server_args) = match &existing_conn {
            Some(conn) if conn.server_command.is_some() => {
                (conn.server_command.clone(), conn.server_args.clone())
            }
            _ => (
                std::env::current_exe().ok(),
                vec!["--kode-workbench-server".to_owned()],
            ),
        };
        let conn = Connection {
            url: published_url.clone(),
            token_file: existing_conn
                .as_ref()
                .map(|c| c.token_file.clone())
                .unwrap_or_else(|| root.join("workbench-admin.token")),
            server_command,
            server_config: Some(
                existing_conn
                    .and_then(|c| c.server_config)
                    .unwrap_or_else(|| root.join("workbench-server.json")),
            ),
            server_args,
            owner: Some("headless".to_owned()),
        };
        write_private_atomic(&connection_path, &serde_json::to_vec_pretty(&conn)?)?;
        Ok(Some(Self {
            connection_path,
            published_url,
            previous_bytes,
        }))
    }
}

impl Drop for HeadlessWorkbenchLease {
    fn drop(&mut self) {
        // Another frontend may have reseated the document while we ran (a
        // desktop moved a stale origin to a fresh port, for instance). Our
        // lease owns only the document that still names our own origin.
        if current_origin(&self.connection_path).as_deref() != Some(self.published_url.as_str()) {
            return;
        }
        match &self.previous_bytes {
            Some(prev) => {
                let _ = write_private_atomic(&self.connection_path, prev);
            }
            // Keep workbench-server.json & workbench.sqlite intact; they are
            // what a frontend needs to start its own service.
            None => {
                let _ = std::fs::remove_file(&self.connection_path);
            }
        }
    }
}

fn current_origin(path: &Path) -> Option<String> {
    let bytes = std::fs::read(path).ok()?;
    let conn: Connection = serde_json::from_slice(&bytes).ok()?;
    Some(conn.url)
}

fn read_or_create_admin_token(path: &Path) -> Result<String> {
    if let Ok(existing) = std::fs::read_to_string(path) {
        let trimmed = existing.trim();
        if trimmed.len() >= 32 {
            return Ok(trimmed.to_owned());
        }
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let token = format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    );
    write_private_atomic(path, format!("{token}\n").as_bytes())?;
    Ok(token)
}

fn write_private_atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    use std::io::Write;
    let parent = path
        .parent()
        .context("target file must have a parent directory")?;
    std::fs::create_dir_all(parent)?;
    let temp = parent.join(format!(
        ".{}.{}.tmp",
        path.file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("workbench"),
        uuid::Uuid::new_v4().simple()
    ));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let res = (|| -> Result<()> {
        let mut file = options.open(&temp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(&temp, path)?;
        Ok(())
    })();
    if res.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    res
}

/// Notify an already-running shared workbench service to reload saved cloud settings.
pub async fn reload_workbench_host(origin: &str, token: &str) -> Result<()> {
    let client = probe_client()?;
    client
        .post(format!(
            "{}/api/v1/host/reload",
            origin.trim_end_matches('/')
        ))
        .bearer_auth(token)
        .json(&json!({}))
        .send()
        .await?
        .error_for_status()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{Ipv4Addr, SocketAddr};

    /// A desktop's document. Every path stays inside `root`: the lease follows
    /// the token and config paths a previous document names, so a relative one
    /// would be resolved against the working directory and leak out of the
    /// temporary directory.
    fn doc(root: &Path, url: &str) -> Value {
        json!({
            "url": url,
            "token_file": root.join("admin.token"),
            "server_command": "/Applications/kode.app/Contents/MacOS/kode-gui",
            "server_config": root.join("workbench-server.json"),
            "server_args": ["--kode-workbench-server"],
        })
    }

    fn publish(conn_path: &Path, port: u16) -> Option<HeadlessWorkbenchLease> {
        let (_, _, existing, path, previous) =
            HeadlessWorkbenchLease::prepare_at(conn_path.to_path_buf(), "headless-test").unwrap();
        HeadlessWorkbenchLease::publish(
            SocketAddr::from((Ipv4Addr::LOCALHOST, port)),
            existing,
            path,
            previous,
        )
        .unwrap()
    }

    /// A finished headless run must not leave its document behind: the next
    /// frontend would find a dead port and never start its own service.
    #[test]
    fn lease_removes_the_document_it_created() {
        let root = tempfile::tempdir().unwrap();
        let conn_path = root.path().join("workbench-connection.json");
        let lease = publish(&conn_path, 47870).expect("loopback publishes");
        assert!(conn_path.exists());
        assert_eq!(
            current_origin(&conn_path).as_deref(),
            Some("http://127.0.0.1:47870")
        );
        drop(lease);
        assert!(!conn_path.exists(), "a created document is withdrawn");
    }

    /// A document that existed before the headless run is put back verbatim.
    #[test]
    fn lease_restores_the_previous_document() {
        let root = tempfile::tempdir().unwrap();
        let conn_path = root.path().join("workbench-connection.json");
        let previous =
            serde_json::to_vec_pretty(&doc(root.path(), "http://127.0.0.1:52657")).unwrap();
        std::fs::write(&conn_path, &previous).unwrap();

        let lease = publish(&conn_path, 47870).expect("loopback publishes");
        assert_eq!(
            current_origin(&conn_path).as_deref(),
            Some("http://127.0.0.1:47870")
        );
        drop(lease);
        assert_eq!(std::fs::read(&conn_path).unwrap(), previous);
    }

    /// A frontend that reseated the document off the headless port owns it now;
    /// the lease must not undo that.
    #[test]
    fn lease_leaves_a_reseated_document_alone() {
        let root = tempfile::tempdir().unwrap();
        let conn_path = root.path().join("workbench-connection.json");
        let lease = publish(&conn_path, 47870).expect("loopback publishes");
        let reseated =
            serde_json::to_vec_pretty(&doc(root.path(), "http://127.0.0.1:61234")).unwrap();
        std::fs::write(&conn_path, &reseated).unwrap();

        drop(lease);
        assert_eq!(std::fs::read(&conn_path).unwrap(), reseated);
    }

    /// The document says who published it, so a desktop knows it may attach to
    /// this host but must not replace or re-point it.
    #[test]
    fn published_document_is_marked_headless() {
        let root = tempfile::tempdir().unwrap();
        let conn_path = root.path().join("workbench-connection.json");
        let lease = publish(&conn_path, 47870).expect("loopback publishes");
        let (_, _, conn) = read_connection_with_token(&conn_path).unwrap().unwrap();
        assert_eq!(conn.owner.as_deref(), Some("headless"));
        drop(lease);
    }

    /// Only loopback and wildcard binds are shared with the machine's other
    /// frontends. A routable address would publish an origin nobody on this
    /// machine can reach.
    #[test]
    fn non_loopback_publish_is_declined() {
        let root = tempfile::tempdir().unwrap();
        let conn_path = root.path().join("workbench-connection.json");
        let lease = HeadlessWorkbenchLease::publish(
            SocketAddr::from(([192, 0, 2, 10], 47870)),
            None,
            conn_path.clone(),
            None,
        )
        .unwrap();
        assert!(lease.is_none());
        assert!(!conn_path.exists());
    }

    /// `--pair-direct` binds the wildcard address; its document still points at
    /// loopback, which is what local dsh and kode CLI clients use.
    #[test]
    fn wildcard_publish_names_the_loopback_origin() {
        let root = tempfile::tempdir().unwrap();
        let conn_path = root.path().join("workbench-connection.json");
        let lease = HeadlessWorkbenchLease::publish(
            SocketAddr::from((Ipv4Addr::UNSPECIFIED, 47870)),
            None,
            conn_path.clone(),
            None,
        )
        .unwrap()
        .expect("wildcard publishes");
        assert_eq!(
            current_origin(&conn_path).as_deref(),
            Some("http://127.0.0.1:47870")
        );
        drop(lease);
    }
}
