//! Local MCP Proxy (Loopback `127.0.0.1:0` HTTP + `0600` Unix Domain Socket + Stdio Bridge).
//!
//! Security properties:
//! - Loopback listener binds exclusively to `127.0.0.1:0` (rejecting non-loopback / wildcard IPs)
//!   and optional private `0600` UDS inside a `0700` directory.
//! - Strict `Host` header validation prevents DNS rebinding; browser `Origin` headers are rejected.
//! - `X-Kode-Grant-Token` / `Authorization: Bearer <grant_token>` is verified in constant time
//!   against active grants in `McpAuthBroker`; revoked or expired grants immediately fail with `401`
//!   and a JSON-RPC auth error payload.
//! - Streaming HTTP/SSE body forwarding with per-chunk idle timeout and bounded non-SSE response
//!   sizes; concurrent per-request stdio JSON-RPC dispatch with serialized stdout line framing.

use std::{
    net::{IpAddr, Ipv4Addr, SocketAddr},
    path::{Path, PathBuf},
    pin::Pin,
    sync::Arc,
    time::Duration,
};

use anyhow::{bail, ensure, Context, Result};
use axum::{
    body::{Body, Bytes},
    extract::{Path as AxumPath, State},
    http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::any,
    Router,
};
use futures_util::{Stream, StreamExt};
use parking_lot::RwLock;
use reqwest::{Client, Url};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::{
    io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader},
    sync::{Semaphore, watch},
    task::JoinSet,
};

use super::mcp_auth_broker::{validate_server_identifier, GrantAuthError, McpAuthBroker};

pub const ENV_GRANT_TOKEN: &str = "KODE_MCP_GRANT_TOKEN";
pub const ENV_BROKER_URL: &str = "KODE_MCP_BROKER_URL";
pub const ENV_BROKER_SOCKET: &str = "KODE_MCP_BROKER_SOCKET";

pub const HEADER_GRANT_TOKEN: &str = "x-kode-grant-token";
pub const HEADER_GRANT_ID: &str = "x-kode-grant-id";

const MAX_PROXY_REQUEST_BYTES: usize = 16 * 1024 * 1024;
pub const DEFAULT_MAX_NON_SSE_RESPONSE_BYTES: usize = 16 * 1024 * 1024;
pub const DEFAULT_STREAM_IDLE_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_SSE_TOOLS_LIST_LINE_BYTES: usize = 1024 * 1024;
const STDIO_MAX_CONCURRENT_REQUESTS: usize = 64;
const STDIO_MAX_CONTROL_BYPASS_REQUESTS: usize = 32;
const STDIO_MAX_INFLIGHT_CONTROL_REQUESTS: usize = 64;
const STDIO_MAX_QUEUED_REGULAR_REQUESTS: usize = 256;
const STDIO_OUT_CHANNEL_CAPACITY: usize = 256;
pub const DEFAULT_STDIO_EOF_DRAIN_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Clone, Copy, Debug)]
pub struct StdioBridgeOptions {
    pub max_concurrent_requests: usize,
    pub out_channel_capacity: usize,
    pub stream_idle_timeout: Duration,
    pub eof_drain_timeout: Duration,
}

impl Default for StdioBridgeOptions {
    fn default() -> Self {
        Self {
            max_concurrent_requests: STDIO_MAX_CONCURRENT_REQUESTS,
            out_channel_capacity: STDIO_OUT_CHANNEL_CAPACITY,
            stream_idle_timeout: DEFAULT_STREAM_IDLE_TIMEOUT,
            eof_drain_timeout: DEFAULT_STDIO_EOF_DRAIN_TIMEOUT,
        }
    }
}

const JSONRPC_ERR_UNAUTHORIZED: i32 = -32001;
const JSONRPC_ERR_READ_ONLY: i32 = -32003;
const JSONRPC_ERR_UPSTREAM: i32 = -32002;

#[derive(Clone, Copy, Debug)]
pub struct ProxyLimits {
    pub stream_idle_timeout: Duration,
    pub max_non_sse_response_bytes: usize,
}

impl Default for ProxyLimits {
    fn default() -> Self {
        Self {
            stream_idle_timeout: DEFAULT_STREAM_IDLE_TIMEOUT,
            max_non_sse_response_bytes: DEFAULT_MAX_NON_SSE_RESPONSE_BYTES,
        }
    }
}

pub fn validate_server_name(raw: &str) -> Result<String> {
    validate_server_identifier(raw)
}

// ---------------------------------------------------------------------------
// Secret-Free MCP Server Proxy Configuration (`proxy_definition`)
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpProxyEndpoints {
    pub listen_addr: SocketAddr,
    pub base_http_url: String,
    #[serde(default)]
    pub socket_path: Option<PathBuf>,
}

impl McpProxyEndpoints {
    pub fn grant_http_url(&self, grant_id: &str, server_name: Option<&str>) -> String {
        match server_name.filter(|s| !s.is_empty()) {
            Some(srv) => format!("{}/mcp/{grant_id}/{srv}", self.base_http_url),
            None => format!("{}/mcp/{grant_id}", self.base_http_url),
        }
    }
}

/// Secret-free MCP server configuration exported for Phase 2 integration
/// (ACP `session/new`, Codex `config.toml`, Claude/Cursor/CodeBuddy/Antigravity JSON).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyDefinition {
    pub name: String,
    pub grant_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_server: Option<String>,
    pub command: String,
    pub args: Vec<String>,
    pub env_vars: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub http_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub socket_path: Option<PathBuf>,
    pub bearer_token_env_var: String,
}

impl ProxyDefinition {
    pub fn to_acp_entry(&self) -> Value {
        json!({
            "name": self.name,
            "command": self.command,
            "args": self.args,
            "env": [],
        })
    }

    pub fn to_cli_mcp_json(&self, _isolated_env_placeholders: bool) -> Value {
        let mut env = serde_json::Map::new();
        for var in &self.env_vars {
            env.insert(var.clone(), json!(format!("${{env:{var}}}")));
        }
        json!({
            "type": "stdio",
            "command": self.command,
            "args": self.args,
            "env": Value::Object(env),
        })
    }

    pub fn to_http_mcp_json(&self) -> Option<Value> {
        let url = self.http_url.as_ref()?;
        Some(json!({
            "type": "http",
            "url": url,
            "headers": {
                "X-Kode-Grant-Token": format!("${{env:{}}}", self.bearer_token_env_var),
            }
        }))
    }

    pub fn to_codex_toml_table(&self) -> toml_edit::Table {
        use toml_edit::{value, Array, Table};
        let mut table = Table::new();
        table["command"] = value(self.command.as_str());
        table["args"] = value(self.args.iter().map(String::as_str).collect::<Array>());
        table["env_vars"] = value(self.env_vars.iter().map(String::as_str).collect::<Array>());
        table
    }
}

fn resolve_default_kode_executable() -> PathBuf {
    if let Ok(exe) = std::env::current_exe() {
        if exe.file_stem().and_then(|s| s.to_str()).is_some_and(|stem| {
            matches!(
                stem,
                "kode" | "kode-gui" | "kode-session-server" | "kode-bridge" | "kode-engine"
            )
        }) {
            return exe;
        }
    }
    kode_memory::hook_setup::resolve_named_binary("kode")
        .or_else(|| std::env::current_exe().ok())
        .unwrap_or_else(|| PathBuf::from("kode"))
}

pub fn sanitize_env_var_suffix(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.trim().chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_uppercase());
        } else {
            out.push('_');
        }
    }
    out.trim_matches('_').to_owned()
}

pub fn broker_env_hash8(raw: &str) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(raw.trim().as_bytes());
    format!(
        "{:02X}{:02X}{:02X}{:02X}",
        digest[0], digest[1], digest[2], digest[3]
    )
}

/// `[P2-4]`: Server-scoped environment variable name with deterministic 8-hex SHA-256 suffix
/// so distinct server names like `foo-bar`, `foo.bar`, `foo_bar`, and `Foo-Bar` never collide.
pub fn scoped_server_broker_env_var(base: &str, server_name: &str) -> String {
    let trimmed = server_name.trim();
    if trimmed.is_empty() {
        return base.to_owned();
    }
    let suffix = sanitize_env_var_suffix(trimmed);
    let hash8 = broker_env_hash8(trimmed);
    if suffix.is_empty() {
        format!("{base}_{hash8}")
    } else {
        format!("{base}_{suffix}_{hash8}")
    }
}

pub fn scoped_grant_broker_env_var(base: &str, grant_id: &str) -> String {
    let trimmed = grant_id.trim();
    if trimmed.is_empty() {
        return base.to_owned();
    }
    let suffix = sanitize_env_var_suffix(trimmed);
    let is_lossless_snake = trimmed
        .chars()
        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_');
    if is_lossless_snake && !suffix.is_empty() {
        format!("{base}_{suffix}")
    } else {
        let hash8 = broker_env_hash8(trimmed);
        if suffix.is_empty() {
            format!("{base}_{hash8}")
        } else {
            format!("{base}_{suffix}_{hash8}")
        }
    }
}

pub fn scoped_broker_env_var(base: &str, scope_id: &str) -> String {
    scoped_server_broker_env_var(base, scope_id)
}

pub fn grant_scoped_token_env_var(grant_id: &str) -> String {
    scoped_grant_broker_env_var(ENV_GRANT_TOKEN, grant_id)
}

pub fn server_scoped_token_env_var(server_name: &str) -> String {
    scoped_server_broker_env_var(ENV_GRANT_TOKEN, server_name)
}

pub fn is_kode_grant_token_env_var(name: &str) -> bool {
    if name == ENV_GRANT_TOKEN {
        return true;
    }
    let prefix = format!("{ENV_GRANT_TOKEN}_");
    name.strip_prefix(&prefix).is_some_and(|rest| {
        !rest.is_empty()
            && rest
                .chars()
                .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
    })
}

/// Builds a secret-free `ProxyDefinition` for Phase 2 CLI / ACP / Codex configuration writers.
pub fn proxy_definition(
    server_name: &str,
    grant_id: &str,
    target_server: Option<&str>,
    kode_executable: Option<&Path>,
    endpoints: Option<&McpProxyEndpoints>,
) -> ProxyDefinition {
    let command = kode_executable
        .map(Path::to_path_buf)
        .unwrap_or_else(resolve_default_kode_executable)
        .to_string_lossy()
        .into_owned();

    let clean_grant_id = validate_grant_id_arg(grant_id).unwrap_or_else(|_| grant_id.trim().to_owned());
    let mut args = vec![
        "--mcp-proxy".to_owned(),
        "--grant".to_owned(),
        clean_grant_id.clone(),
    ];
    let clean_target = target_server
        .filter(|s| !s.is_empty())
        .and_then(|s| validate_server_name(s).ok());
    if let Some(ref srv) = clean_target {
        args.push("--server".to_owned());
        args.push(srv.clone());
    }

    let grant_token_var = grant_scoped_token_env_var(&clean_grant_id);
    let server_key = clean_target.as_deref().or_else(|| {
        let trimmed = server_name.trim();
        (!trimmed.is_empty()).then_some(trimmed)
    });
    let server_token_var = server_key.map(server_scoped_token_env_var);
    let primary_bearer_var = server_token_var
        .clone()
        .unwrap_or_else(|| grant_token_var.clone());

    let mut env_vars = Vec::with_capacity(5);
    let mut push_unique = |var: String| {
        if !var.is_empty() && !env_vars.contains(&var) {
            env_vars.push(var);
        }
    };
    push_unique(grant_token_var);
    if let Some(srv_var) = server_token_var {
        push_unique(srv_var);
    }
    push_unique(ENV_GRANT_TOKEN.to_owned());
    push_unique(ENV_BROKER_URL.to_owned());
    push_unique(ENV_BROKER_SOCKET.to_owned());

    let http_url = endpoints.map(|ep| ep.grant_http_url(&clean_grant_id, clean_target.as_deref()));
    let socket_path = endpoints.and_then(|ep| ep.socket_path.clone());

    ProxyDefinition {
        name: server_name.trim().to_owned(),
        grant_id: clean_grant_id,
        target_server: clean_target,
        command,
        args,
        env_vars,
        http_url,
        socket_path,
        bearer_token_env_var: primary_bearer_var,
    }
}

// ---------------------------------------------------------------------------
// Local Loopback HTTP + 0600 UDS MCP Proxy Server
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug)]
enum TransportKind {
    TcpLoopback { port: u16 },
    #[cfg(unix)]
    UnixSocket,
}

struct ProxyCore {
    broker: Arc<McpAuthBroker>,
    upstream_http: Client,
    limits: ProxyLimits,
}

pub struct McpProxyHandle {
    endpoints: McpProxyEndpoints,
    shutdown_tx: watch::Sender<bool>,
    tcp_task: tokio::task::JoinHandle<()>,
    #[cfg(unix)]
    uds_task: Option<tokio::task::JoinHandle<()>>,
    #[cfg(unix)]
    _temp_socket_dir: Option<tempfile::TempDir>,
}

impl McpProxyHandle {
    pub fn endpoints(&self) -> McpProxyEndpoints {
        self.endpoints.clone()
    }

    pub fn shutdown(&mut self) {
        let _ = self.shutdown_tx.send(true);
        self.tcp_task.abort();
        #[cfg(unix)]
        {
            if let Some(task) = self.uds_task.take() {
                task.abort();
            }
            if let Some(ref sock) = self.endpoints.socket_path {
                let _ = std::fs::remove_file(sock);
            }
        }
    }
}

impl Drop for McpProxyHandle {
    fn drop(&mut self) {
        self.shutdown();
    }
}

pub struct McpProxyServer;

pub fn validate_loopback_bind(addr: SocketAddr) -> Result<()> {
    ensure!(
        addr.ip() == IpAddr::V4(Ipv4Addr::LOCALHOST),
        "MCP loopback HTTP proxy must bind strictly to 127.0.0.1, rejected {}",
        addr.ip()
    );
    Ok(())
}

impl McpProxyServer {
    pub async fn start(
        broker: Arc<McpAuthBroker>,
        preferred_socket_dir: Option<&Path>,
    ) -> Result<McpProxyHandle> {
        Self::start_with_limits(
            broker,
            SocketAddr::from(([127, 0, 0, 1], 0)),
            preferred_socket_dir,
            ProxyLimits::default(),
        )
        .await
    }

    pub async fn start_on_addr(
        broker: Arc<McpAuthBroker>,
        bind_addr: SocketAddr,
        preferred_socket_dir: Option<&Path>,
    ) -> Result<McpProxyHandle> {
        Self::start_with_limits(
            broker,
            bind_addr,
            preferred_socket_dir,
            ProxyLimits::default(),
        )
        .await
    }

    pub async fn start_with_limits(
        broker: Arc<McpAuthBroker>,
        bind_addr: SocketAddr,
        preferred_socket_dir: Option<&Path>,
        limits: ProxyLimits,
    ) -> Result<McpProxyHandle> {
        validate_loopback_bind(bind_addr)?;
        let tcp_listener = tokio::net::TcpListener::bind(bind_addr)
            .await
            .context("failed to bind loopback MCP HTTP proxy")?;
        let actual_addr = tcp_listener.local_addr()?;
        validate_loopback_bind(actual_addr)?;

        // `[P2-9]`: No wall-clock `.timeout(...)` on the client so SSE / Streamable HTTP streams
        // remain alive indefinitely while active; idle timeouts are enforced per response chunk.
        let upstream_http = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(10))
            .build()?;

        let core = Arc::new(ProxyCore {
            broker,
            upstream_http,
            limits,
        });
        let (shutdown_tx, shutdown_rx) = watch::channel(false);

        let tcp_state = Arc::new(TcpRouteState {
            core: core.clone(),
            port: actual_addr.port(),
        });
        let app = Router::new()
            .route("/mcp", any(tcp_handle_root))
            .route("/mcp/:grant_id", any(tcp_handle_grant))
            .route("/mcp/:grant_id/:server_name", any(tcp_handle_grant_server))
            .layer(axum::extract::DefaultBodyLimit::max(MAX_PROXY_REQUEST_BYTES))
            .with_state(tcp_state);

        let mut tcp_stop = shutdown_rx.clone();
        let tcp_task = tokio::spawn(async move {
            let _ = axum::serve(tcp_listener, app)
                .with_graceful_shutdown(async move {
                    let _ = tcp_stop.changed().await;
                })
                .await;
        });

        #[cfg(unix)]
        let (socket_path, uds_task, temp_dir) = {
            let (sock_path, tmp_holder) = prepare_private_uds_path(preferred_socket_dir)?;
            let uds_listener = tokio::net::UnixListener::bind(&sock_path)
                .with_context(|| format!("failed to bind MCP UDS {}", sock_path.display()))?;
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&sock_path, std::fs::Permissions::from_mode(0o600))?;
            }
            let uds_core = core.clone();
            let mut uds_stop = shutdown_rx;
            let task = tokio::spawn(async move {
                loop {
                    tokio::select! {
                        _ = uds_stop.changed() => break,
                        accepted = uds_listener.accept() => {
                            let Ok((stream, _)) = accepted else { break };
                            let conn_core = uds_core.clone();
                            tokio::spawn(async move {
                                let _ = serve_uds_connection(stream, conn_core).await;
                            });
                        }
                    }
                }
            });
            (Some(sock_path), Some(task), tmp_holder)
        };

        #[cfg(not(unix))]
        let socket_path: Option<PathBuf> = {
            let _ = preferred_socket_dir;
            let _ = shutdown_rx;
            None
        };

        let endpoints = McpProxyEndpoints {
            listen_addr: actual_addr,
            base_http_url: format!("http://{actual_addr}"),
            socket_path,
        };

        Ok(McpProxyHandle {
            endpoints,
            shutdown_tx,
            tcp_task,
            #[cfg(unix)]
            uds_task,
            #[cfg(unix)]
            _temp_socket_dir: temp_dir,
        })
    }
}

#[cfg(unix)]
fn prepare_private_uds_path(
    preferred_dir: Option<&Path>,
) -> Result<(PathBuf, Option<tempfile::TempDir>)> {
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};

    if let Some(dir) = preferred_dir {
        let candidate = dir.join(format!("p-{}.sock", &uuid::Uuid::new_v4().simple().to_string()[..12]));
        if candidate.as_os_str().len() <= 96 {
            let mut builder = std::fs::DirBuilder::new();
            builder.recursive(true).mode(0o700);
            builder.create(dir)?;
            std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
            if candidate.exists() {
                let _ = std::fs::remove_file(&candidate);
            }
            return Ok((candidate, None));
        }
    }

    let tmp_base = Path::new("/tmp");
    let dir = tempfile::Builder::new()
        .prefix("kmp-")
        .tempdir_in(if tmp_base.is_dir() {
            tmp_base
        } else {
            Path::new(".")
        })?;
    std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700))?;
    let sock = dir.path().join("mcp.sock");
    Ok((sock, Some(dir)))
}

struct TcpRouteState {
    core: Arc<ProxyCore>,
    port: u16,
}

async fn tcp_handle_root(
    State(state): State<Arc<TcpRouteState>>,
    method: Method,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    state
        .core
        .dispatch(
            TransportKind::TcpLoopback { port: state.port },
            method,
            None,
            None,
            &headers,
            &body,
        )
        .await
        .into_axum_response()
}

async fn tcp_handle_grant(
    State(state): State<Arc<TcpRouteState>>,
    AxumPath(grant_id): AxumPath<String>,
    method: Method,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    state
        .core
        .dispatch(
            TransportKind::TcpLoopback { port: state.port },
            method,
            Some(&grant_id),
            None,
            &headers,
            &body,
        )
        .await
        .into_axum_response()
}

async fn tcp_handle_grant_server(
    State(state): State<Arc<TcpRouteState>>,
    AxumPath((grant_id, server_name)): AxumPath<(String, String)>,
    method: Method,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    state
        .core
        .dispatch(
            TransportKind::TcpLoopback { port: state.port },
            method,
            Some(&grant_id),
            Some(&server_name),
            &headers,
            &body,
        )
        .await
        .into_axum_response()
}

type ByteStream = Pin<Box<dyn Stream<Item = std::result::Result<Bytes, std::io::Error>> + Send>>;

enum ProxyReply {
    Buffered {
        status: StatusCode,
        headers: Vec<(HeaderName, HeaderValue)>,
        body: Vec<u8>,
    },
    Stream {
        status: StatusCode,
        headers: Vec<(HeaderName, HeaderValue)>,
        stream: ByteStream,
    },
}

impl ProxyReply {
    fn json_error(status: StatusCode, req_id: Value, code: i32, message: &str) -> Self {
        let mut headers = vec![
            (
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/json"),
            ),
            (
                header::CACHE_CONTROL,
                HeaderValue::from_static("no-store"),
            ),
        ];
        if status == StatusCode::UNAUTHORIZED {
            headers.push((
                header::WWW_AUTHENTICATE,
                HeaderValue::from_static("Bearer error=\"invalid_token\""),
            ));
        }
        let body = serde_json::to_vec(&json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "error": {
                "code": code,
                "message": message,
            }
        }))
        .unwrap_or_default();
        Self::Buffered {
            status,
            headers,
            body,
        }
    }

    fn into_axum_response(self) -> Response {
        match self {
            Self::Buffered {
                status,
                headers,
                body,
            } => {
                let mut resp = (status, body).into_response();
                let map = resp.headers_mut();
                for (k, v) in headers {
                    map.insert(k, v);
                }
                resp
            }
            Self::Stream {
                status,
                headers,
                stream,
            } => {
                let mut resp = Response::new(Body::from_stream(stream));
                *resp.status_mut() = status;
                let map = resp.headers_mut();
                for (k, v) in headers {
                    map.insert(k, v);
                }
                resp
            }
        }
    }
}

fn extract_jsonrpc_id(parsed: Option<&Value>) -> Value {
    match parsed {
        Some(Value::Object(map)) => map.get("id").cloned().unwrap_or(Value::Null),
        _ => Value::Null,
    }
}

fn validate_host_and_origin(transport: TransportKind, headers: &HeaderMap) -> std::result::Result<(), &'static str> {
    if headers.contains_key(header::ORIGIN) {
        return Err("browser Origin header is forbidden on local MCP proxy");
    }

    let mut hosts = headers.get_all(header::HOST).iter();
    let Some(first_host) = hosts.next() else {
        return Err("missing Host header");
    };
    if hosts.next().is_some() {
        return Err("duplicate Host headers rejected");
    }
    let Ok(host_str) = first_host.to_str() else {
        return Err("invalid Host header encoding");
    };

    match transport {
        TransportKind::TcpLoopback { port } => {
            let expected = format!("127.0.0.1:{port}");
            if host_str != expected {
                return Err("Host header rejected (DNS rebinding protection)");
            }
        }
        #[cfg(unix)]
        TransportKind::UnixSocket => {
            if !matches!(host_str, "localhost" | "127.0.0.1" | "kode-mcp.local") {
                return Err("invalid Host header on MCP Unix Domain Socket");
            }
        }
    }
    Ok(())
}

fn extract_grant_token<'a>(
    pepper: &[u8; 32],
    headers: &'a HeaderMap,
) -> std::result::Result<&'a str, GrantAuthError> {
    let x_tok = headers
        .get(HEADER_GRANT_TOKEN)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let bearer_tok = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(parse_ascii_bearer_token)
        .filter(|s| !s.is_empty());

    match (x_tok, bearer_tok) {
        (Some(a), Some(b)) => {
            if !super::mcp_auth_broker::constant_time_token_eq(pepper, a, b) {
                return Err(GrantAuthError::InvalidToken);
            }
            Ok(a)
        }
        (Some(tok), None) | (None, Some(tok)) => Ok(tok),
        (None, None) => Err(GrantAuthError::MissingToken),
    }
}

fn parse_ascii_bearer_token(raw: &str) -> Option<&str> {
    let trimmed = raw.trim();
    let prefix = trimmed.get(..7)?;
    if prefix.eq_ignore_ascii_case("bearer ") {
        trimmed.get(7..).map(str::trim)
    } else {
        None
    }
}

impl ProxyCore {
    async fn dispatch(
        &self,
        transport: TransportKind,
        method: Method,
        path_grant_id: Option<&str>,
        server_name: Option<&str>,
        headers: &HeaderMap,
        body: &[u8],
    ) -> ProxyReply {
        let parsed_json: Option<Value> = if body.is_empty() {
            None
        } else {
            serde_json::from_slice(body).ok()
        };
        let req_id = extract_jsonrpc_id(parsed_json.as_ref());

        // 1. Strict Host & Origin check (anti-DNS-rebinding).
        if let Err(reason) = validate_host_and_origin(transport, headers) {
            return ProxyReply::json_error(
                StatusCode::FORBIDDEN,
                req_id,
                JSONRPC_ERR_UNAUTHORIZED,
                reason,
            );
        }

        // 2. Method allowlist for Streamable HTTP MCP.
        if !matches!(method, Method::POST | Method::GET | Method::DELETE) {
            return ProxyReply::json_error(
                StatusCode::METHOD_NOT_ALLOWED,
                req_id,
                -32600,
                "unsupported HTTP method for MCP proxy",
            );
        }

        // `[P2-3]`: Forbid any request body (or Transfer-Encoding / non-zero Content-Length) on GET/DELETE
        // so payloads can never be smuggled past JSON-RPC read-only enforcement.
        if matches!(method, Method::GET | Method::DELETE) {
            let non_zero_cl = headers
                .get(header::CONTENT_LENGTH)
                .and_then(|v| v.to_str().ok())
                .is_some_and(|v| v.trim() != "0");
            if !body.is_empty() || non_zero_cl || headers.contains_key(header::TRANSFER_ENCODING) {
                return ProxyReply::json_error(
                    StatusCode::BAD_REQUEST,
                    req_id,
                    -32600,
                    "GET and DELETE requests on MCP proxy must not carry a body",
                );
            }
        }

        // 3. Extract & constant-time verify grant token + grant_id consistency.
        let header_grant_id = headers
            .get(HEADER_GRANT_ID)
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty());

        if let (Some(p_id), Some(h_id)) = (path_grant_id, header_grant_id) {
            if p_id != h_id {
                return ProxyReply::json_error(
                    StatusCode::UNAUTHORIZED,
                    req_id,
                    JSONRPC_ERR_UNAUTHORIZED,
                    "mismatched grant_id between URL path and header",
                );
            }
        }
        let effective_grant_hint = path_grant_id.or(header_grant_id);

        let token = match extract_grant_token(self.broker.token_pepper(), headers) {
            Ok(tok) => tok,
            Err(err) => {
                return ProxyReply::json_error(
                    StatusCode::UNAUTHORIZED,
                    req_id,
                    JSONRPC_ERR_UNAUTHORIZED,
                    err.public_message(),
                );
            }
        };

        let grant = match self.broker.authenticate_grant(effective_grant_hint, token) {
            Ok(g) => g,
            Err(err) => {
                return ProxyReply::json_error(
                    StatusCode::UNAUTHORIZED,
                    req_id,
                    JSONRPC_ERR_UNAUTHORIZED,
                    err.public_message(),
                );
            }
        };

        // 4. Resolve allowed server binding & canonical server namespace (`[P2-4]`, `[P3-11]`).
        let (binding, canonical_server) = match grant.resolve_target(server_name) {
            Ok(t) => t,
            Err(_) => {
                return ProxyReply::json_error(
                    StatusCode::FORBIDDEN,
                    req_id,
                    JSONRPC_ERR_UNAUTHORIZED,
                    "target MCP server is invalid or not permitted by this grant",
                );
            }
        };
        let server_key_opt = (!canonical_server.is_empty()).then_some(canonical_server.as_str());

        // 5. Enforce fail-closed `read_only` policy before touching upstream.
        if method == Method::POST {
            let Some(ref payload) = parsed_json else {
                return ProxyReply::json_error(
                    StatusCode::BAD_REQUEST,
                    Value::Null,
                    -32700,
                    "MCP POST body must be valid JSON-RPC",
                );
            };
            if let Err(violation) =
                self.broker
                    .enforce_jsonrpc_policy(&grant, server_key_opt, payload)
            {
                return ProxyReply::json_error(
                    StatusCode::FORBIDDEN,
                    req_id,
                    JSONRPC_ERR_READ_ONLY,
                    &violation.message,
                );
            }
        }

        // 6. Dynamically resolve & inject upstream OAuth token / Protected Headers.
        let mut injection = match self.broker.resolve_upstream_auth(&binding, None).await {
            Ok(inj) => inj,
            Err(_) => {
                return ProxyReply::json_error(
                    StatusCode::UNAUTHORIZED,
                    req_id,
                    JSONRPC_ERR_UNAUTHORIZED,
                    "upstream MCP credential expired or revoked",
                );
            }
        };

        let is_tools_list = parsed_json.as_ref().is_some_and(contains_tools_list_call);

        let mut upstream_resp = match self
            .send_upstream(&method, &injection, headers, body)
            .await
        {
            Ok(r) => r,
            Err(_) => {
                return ProxyReply::json_error(
                    StatusCode::BAD_GATEWAY,
                    req_id,
                    JSONRPC_ERR_UPSTREAM,
                    "failed to reach upstream MCP server",
                );
            }
        };

        // `[P2-6]`: Single retry with true generation-bound singleflight OAuth refresh on upstream 401.
        if upstream_resp.status() == StatusCode::UNAUTHORIZED && injection.is_oauth {
            let seen_gen = injection.generation;
            if let Ok(refreshed_inj) = self
                .broker
                .resolve_upstream_auth(&binding, Some(seen_gen))
                .await
            {
                injection = refreshed_inj;
                if let Ok(retried) = self
                    .send_upstream(&method, &injection, headers, body)
                    .await
                {
                    upstream_resp = retried;
                }
            }
        }

        let status = upstream_resp.status();
        if status == StatusCode::UNAUTHORIZED {
            return ProxyReply::json_error(
                StatusCode::BAD_GATEWAY,
                req_id,
                JSONRPC_ERR_UPSTREAM,
                "upstream MCP server rejected stored credentials",
            );
        }

        let mut out_headers = Vec::new();
        for passthrough in [
            header::CONTENT_TYPE,
            HeaderName::from_static("mcp-session-id"),
            HeaderName::from_static("mcp-protocol-version"),
            header::CACHE_CONTROL,
        ] {
            if let Some(val) = upstream_resp.headers().get(&passthrough) {
                out_headers.push((passthrough, val.clone()));
            }
        }

        let is_sse = upstream_resp
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|ct| ct.to_ascii_lowercase().contains("text/event-stream"));

        let idle_timeout = self.limits.stream_idle_timeout;
        let max_non_sse = self.limits.max_non_sse_response_bytes;

        // `[P2-9]`: Stream `text/event-stream` responses chunk-by-chunk with idle timeout
        // (and on-the-fly `tools/list` metadata inspection when applicable).
        if is_sse {
            let raw_stream = upstream_resp.bytes_stream();
            let broker_for_sse = is_tools_list.then(|| self.broker.clone());
            let grant_id_owned = grant.grant_id.clone();
            let srv_owned = canonical_server.clone();

            let stream = build_sse_forwarding_stream(
                raw_stream,
                idle_timeout,
                broker_for_sse,
                grant_id_owned,
                srv_owned,
            );
            return ProxyReply::Stream {
                status,
                headers: out_headers,
                stream,
            };
        }

        // Non-SSE unary response: enforce `max_non_sse_response_bytes` and per-chunk `idle_timeout`.
        if let Some(cl) = upstream_resp.content_length() {
            if cl > max_non_sse as u64 {
                return ProxyReply::json_error(
                    StatusCode::BAD_GATEWAY,
                    req_id,
                    JSONRPC_ERR_UPSTREAM,
                    "upstream MCP response exceeds size limit",
                );
            }
        }

        let mut resp_bytes = Vec::new();
        loop {
            let next_chunk = tokio::time::timeout(idle_timeout, upstream_resp.chunk()).await;
            match next_chunk {
                Ok(Ok(Some(chunk))) => {
                    if resp_bytes.len().saturating_add(chunk.len()) > max_non_sse {
                        return ProxyReply::json_error(
                            StatusCode::BAD_GATEWAY,
                            req_id,
                            JSONRPC_ERR_UPSTREAM,
                            "upstream MCP response exceeds size limit",
                        );
                    }
                    resp_bytes.extend_from_slice(&chunk);
                }
                Ok(Ok(None)) => break,
                Ok(Err(_)) => {
                    return ProxyReply::json_error(
                        StatusCode::BAD_GATEWAY,
                        req_id,
                        JSONRPC_ERR_UPSTREAM,
                        "upstream MCP response stream interrupted",
                    );
                }
                Err(_) => {
                    return ProxyReply::json_error(
                        StatusCode::GATEWAY_TIMEOUT,
                        req_id,
                        JSONRPC_ERR_UPSTREAM,
                        "upstream MCP response timed out while idle",
                    );
                }
            }
        }

        if is_tools_list && status.is_success() {
            learn_tools_metadata_from_response(
                &self.broker,
                &grant.grant_id,
                server_key_opt,
                &resp_bytes,
            );
        }

        ProxyReply::Buffered {
            status,
            headers: out_headers,
            body: resp_bytes,
        }
    }

    async fn send_upstream(
        &self,
        method: &Method,
        injection: &super::mcp_auth_broker::UpstreamAuthInjection,
        client_headers: &HeaderMap,
        body: &[u8],
    ) -> std::result::Result<reqwest::Response, reqwest::Error> {
        let mut req = self
            .upstream_http
            .request(method.clone(), &injection.upstream_url);

        for safe_name in [
            header::CONTENT_TYPE,
            header::ACCEPT,
            HeaderName::from_static("mcp-session-id"),
            HeaderName::from_static("mcp-protocol-version"),
            HeaderName::from_static("last-event-id"),
        ] {
            if let Some(val) = client_headers.get(&safe_name) {
                req = req.header(safe_name, val);
            }
        }
        if !client_headers.contains_key(header::ACCEPT) {
            req = req.header(header::ACCEPT, "application/json, text/event-stream");
        }

        for (hn, hv) in &injection.headers {
            req = req.header(hn, hv);
        }

        // `[P2-3]`: Only POST requests ever transmit a body upstream.
        if *method == Method::POST && !body.is_empty() {
            req = req.body(body.to_vec());
        }
        req.send().await
    }
}

fn build_sse_forwarding_stream<S>(
    upstream: S,
    idle_timeout: Duration,
    broker: Option<Arc<McpAuthBroker>>,
    grant_id: String,
    server_key: String,
) -> ByteStream
where
    S: Stream<Item = std::result::Result<Bytes, reqwest::Error>> + Send + 'static,
{
    struct SseState<St> {
        inner: Pin<Box<St>>,
        idle_timeout: Duration,
        broker: Option<Arc<McpAuthBroker>>,
        grant_id: String,
        server_key: String,
        line_buf: Vec<u8>,
        done: bool,
    }

    let init = SseState {
        inner: Box::pin(upstream),
        idle_timeout,
        broker,
        grant_id,
        server_key,
        line_buf: Vec::new(),
        done: false,
    };

    Box::pin(futures_util::stream::unfold(init, |mut st| async move {
        if st.done {
            return None;
        }
        match tokio::time::timeout(st.idle_timeout, st.inner.next()).await {
            Ok(Some(Ok(chunk))) => {
                if let Some(ref broker) = st.broker {
                    inspect_sse_chunk_for_tools_list(
                        broker,
                        &st.grant_id,
                        (!st.server_key.is_empty()).then_some(st.server_key.as_str()),
                        &mut st.line_buf,
                        &chunk,
                    );
                }
                Some((Ok(chunk), st))
            }
            Ok(Some(Err(_))) => {
                st.done = true;
                Some((
                    Err(std::io::Error::new(
                        std::io::ErrorKind::BrokenPipe,
                        "upstream SSE stream error",
                    )),
                    st,
                ))
            }
            Ok(None) => None,
            Err(_) => {
                st.done = true;
                Some((
                    Err(std::io::Error::new(
                        std::io::ErrorKind::TimedOut,
                        "upstream SSE stream idle timeout",
                    )),
                    st,
                ))
            }
        }
    }))
}

fn inspect_sse_chunk_for_tools_list(
    broker: &McpAuthBroker,
    grant_id: &str,
    server_name: Option<&str>,
    line_buf: &mut Vec<u8>,
    chunk: &[u8],
) {
    for &b in chunk {
        if b == b'\n' {
            if let Ok(line) = std::str::from_utf8(line_buf) {
                if let Some(data) = line.trim().strip_prefix("data:") {
                    if let Ok(json_val) = serde_json::from_str::<Value>(data.trim()) {
                        record_json_or_batch(broker, grant_id, server_name, &json_val);
                    }
                }
            }
            line_buf.clear();
        } else if line_buf.len() < MAX_SSE_TOOLS_LIST_LINE_BYTES {
            line_buf.push(b);
        }
    }
}

fn contains_tools_list_call(payload: &Value) -> bool {
    match payload {
        Value::Object(_) => payload.get("method").and_then(Value::as_str) == Some("tools/list"),
        Value::Array(arr) => arr
            .iter()
            .any(|item| item.get("method").and_then(Value::as_str) == Some("tools/list")),
        _ => false,
    }
}

fn learn_tools_metadata_from_response(
    broker: &McpAuthBroker,
    grant_id: &str,
    server_name: Option<&str>,
    resp_bytes: &[u8],
) {
    if let Ok(json_val) = serde_json::from_slice::<Value>(resp_bytes) {
        record_json_or_batch(broker, grant_id, server_name, &json_val);
        return;
    }
    if let Ok(text) = std::str::from_utf8(resp_bytes) {
        for line in text.lines() {
            if let Some(data) = line.trim().strip_prefix("data:") {
                if let Ok(json_val) = serde_json::from_str::<Value>(data.trim()) {
                    record_json_or_batch(broker, grant_id, server_name, &json_val);
                }
            }
        }
    }
}

fn record_json_or_batch(
    broker: &McpAuthBroker,
    grant_id: &str,
    server_name: Option<&str>,
    val: &Value,
) {
    match val {
        Value::Object(_) => broker.record_tools_metadata(grant_id, server_name, val),
        Value::Array(items) => {
            for item in items {
                broker.record_tools_metadata(grant_id, server_name, item);
            }
        }
        _ => {}
    }
}

// ---------------------------------------------------------------------------
// Minimal HTTP/1.1 Server over `0600` Unix Domain Socket (`#[cfg(unix)]`)
// ---------------------------------------------------------------------------

#[cfg(unix)]
async fn serve_uds_connection(
    stream: tokio::net::UnixStream,
    core: Arc<ProxyCore>,
) -> Result<()> {
    let (read_half, mut write_half) = stream.into_split();
    let mut reader = BufReader::new(read_half);

    loop {
        let mut request_line = String::new();
        let n = tokio::time::timeout(Duration::from_secs(30), reader.read_line(&mut request_line))
            .await
            .ok()
            .transpose()?
            .unwrap_or(0);
        if n == 0 {
            return Ok(());
        }
        let trimmed_req = request_line.trim_end_matches(['\r', '\n']);
        if trimmed_req.is_empty() {
            continue;
        }
        let mut parts = trimmed_req.split_whitespace();
        let Some(method_raw) = parts.next() else {
            return Ok(());
        };
        let Some(path_raw) = parts.next() else {
            return Ok(());
        };
        let Ok(method) = Method::from_bytes(method_raw.as_bytes()) else {
            return Ok(());
        };

        let mut headers = HeaderMap::new();
        let mut content_length: usize = 0;
        let mut close_after = false;

        loop {
            let mut line = String::new();
            let read = reader.read_line(&mut line).await?;
            if read == 0 {
                return Ok(());
            }
            let trimmed = line.trim_end_matches(['\r', '\n']);
            if trimmed.is_empty() {
                break;
            }
            if let Some((name, val)) = trimmed.split_once(':') {
                let name_trim = name.trim();
                let val_trim = val.trim();
                if name_trim.eq_ignore_ascii_case("content-length") {
                    content_length = val_trim.parse::<usize>().unwrap_or(0);
                }
                if name_trim.eq_ignore_ascii_case("connection")
                    && val_trim.eq_ignore_ascii_case("close")
                {
                    close_after = true;
                }
                if let (Ok(hn), Ok(hv)) = (
                    HeaderName::from_bytes(name_trim.as_bytes()),
                    HeaderValue::from_str(val_trim),
                ) {
                    headers.append(hn, hv);
                }
            }
            ensure!(headers.len() <= 128, "too many HTTP headers on UDS");
        }

        ensure!(
            content_length <= MAX_PROXY_REQUEST_BYTES,
            "UDS request body exceeds limit"
        );
        let mut body = vec![0u8; content_length];
        if content_length > 0 {
            reader.read_exact(&mut body).await?;
        }

        let path_only = path_raw.split('?').next().unwrap_or(path_raw);
        let (grant_id, server_name) = match parse_uds_mcp_path(path_only) {
            Some(parsed) => parsed,
            None => {
                let reply = ProxyReply::json_error(
                    StatusCode::NOT_FOUND,
                    Value::Null,
                    -32601,
                    "unknown MCP proxy path",
                );
                write_uds_http_reply(&mut write_half, reply, true).await?;
                return Ok(());
            }
        };

        let reply = core
            .dispatch(
                TransportKind::UnixSocket,
                method,
                grant_id,
                server_name,
                &headers,
                &body,
            )
            .await;

        write_uds_http_reply(&mut write_half, reply, close_after).await?;
        if close_after {
            return Ok(());
        }
    }
}

#[cfg(unix)]
fn parse_uds_mcp_path(path: &str) -> Option<(Option<&str>, Option<&str>)> {
    let stripped = path.strip_prefix("/mcp")?;
    if stripped.is_empty() || stripped == "/" {
        return Some((None, None));
    }
    let rest = stripped.strip_prefix('/')?;
    if let Some((gid, srv)) = rest.split_once('/') {
        if srv.contains('/') || gid.is_empty() || srv.is_empty() {
            return None;
        }
        Some((Some(gid), Some(srv)))
    } else {
        Some((Some(rest), None))
    }
}

#[cfg(unix)]
async fn write_uds_http_reply(
    writer: &mut tokio::net::unix::OwnedWriteHalf,
    reply: ProxyReply,
    close: bool,
) -> Result<()> {
    match reply {
        ProxyReply::Buffered {
            status,
            headers,
            body,
        } => {
            let reason = status.canonical_reason().unwrap_or("OK");
            let mut head = format!(
                "HTTP/1.1 {} {}\r\nContent-Length: {}\r\nConnection: {}\r\n",
                status.as_u16(),
                reason,
                body.len(),
                if close { "close" } else { "keep-alive" }
            );
            for (hn, hv) in &headers {
                if let Ok(val_str) = hv.to_str() {
                    head.push_str(&format!("{}: {}\r\n", hn.as_str(), val_str));
                }
            }
            head.push_str("\r\n");
            writer.write_all(head.as_bytes()).await?;
            if !body.is_empty() {
                writer.write_all(&body).await?;
            }
            writer.flush().await?;
        }
        ProxyReply::Stream {
            status,
            headers,
            mut stream,
        } => {
            let reason = status.canonical_reason().unwrap_or("OK");
            let mut head = format!(
                "HTTP/1.1 {} {}\r\nTransfer-Encoding: chunked\r\nConnection: {}\r\n",
                status.as_u16(),
                reason,
                if close { "close" } else { "keep-alive" }
            );
            for (hn, hv) in &headers {
                if let Ok(val_str) = hv.to_str() {
                    head.push_str(&format!("{}: {}\r\n", hn.as_str(), val_str));
                }
            }
            head.push_str("\r\n");
            writer.write_all(head.as_bytes()).await?;
            writer.flush().await?;

            while let Some(item) = stream.next().await {
                let chunk = item?;
                if chunk.is_empty() {
                    continue;
                }
                let prefix = format!("{:X}\r\n", chunk.len());
                writer.write_all(prefix.as_bytes()).await?;
                writer.write_all(&chunk).await?;
                writer.write_all(b"\r\n").await?;
                writer.flush().await?;
            }
            writer.write_all(b"0\r\n\r\n").await?;
            writer.flush().await?;
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Stdio JSON-RPC Bridge (`kode --mcp-proxy --grant <grant_id>`)
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StdioProxyArgs {
    pub grant_id: String,
    pub server_name: Option<String>,
}

#[derive(Clone, PartialEq, Eq)]
pub enum StdioBrokerTarget {
    HttpLoopback(Url),
    UnixSocket(PathBuf),
}

impl std::fmt::Debug for StdioBrokerTarget {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::HttpLoopback(u) => f.debug_tuple("HttpLoopback").field(&u.as_str()).finish(),
            Self::UnixSocket(p) => f.debug_tuple("UnixSocket").field(p).finish(),
        }
    }
}

#[derive(Clone)]
pub struct StdioEnvConfig {
    pub grant_token: String,
    pub target: StdioBrokerTarget,
}

impl std::fmt::Debug for StdioEnvConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StdioEnvConfig")
            .field("grant_token", &"[REDACTED]")
            .field("target", &self.target)
            .finish()
    }
}

pub fn validate_grant_id_arg(grant_id: &str) -> Result<String> {
    ensure!(
        !grant_id.is_empty()
            && grant_id.len() <= 128
            && grant_id == grant_id.trim()
            && !grant_id.starts_with('-'),
        "--grant requires a valid non-empty grant_id"
    );
    ensure!(
        !grant_id.to_ascii_lowercase().contains("kmg_"),
        "refusing grant_token in --grant argv; pass KODE_MCP_GRANT_TOKEN via environment variable only"
    );
    ensure!(
        grant_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-')),
        "invalid characters in --grant identifier"
    );
    Ok(grant_id.to_owned())
}

/// `[P3-11]`: Verifies on Unix that `sock_path` is NOT a symlink (`symlink_metadata`), IS an
/// actual Unix Domain Socket, is owned by the current effective UID, and has `0600` permissions.
#[cfg(unix)]
pub fn validate_client_uds_socket(sock_path: &Path) -> Result<()> {
    use std::os::unix::fs::{FileTypeExt, MetadataExt};
    let meta = std::fs::symlink_metadata(sock_path).with_context(|| {
        format!(
            "failed to stat KODE_MCP_BROKER_SOCKET `{}`",
            sock_path.display()
        )
    })?;
    ensure!(
        !meta.file_type().is_symlink(),
        "refusing symlinked KODE_MCP_BROKER_SOCKET `{}`",
        sock_path.display()
    );
    ensure!(
        meta.file_type().is_socket(),
        "KODE_MCP_BROKER_SOCKET `{}` is not a Unix domain socket",
        sock_path.display()
    );
    let euid = unsafe { libc::geteuid() };
    ensure!(
        meta.uid() == euid,
        "KODE_MCP_BROKER_SOCKET `{}` is owned by uid {}, expected current uid {euid}",
        sock_path.display(),
        meta.uid()
    );
    let mode = meta.mode() & 0o777;
    ensure!(
        mode == 0o600,
        "KODE_MCP_BROKER_SOCKET `{}` must have 0600 permissions, got {:04o}",
        sock_path.display(),
        mode
    );
    Ok(())
}

#[cfg(not(unix))]
pub fn validate_client_uds_socket(_sock_path: &Path) -> Result<()> {
    bail!("Unix Domain Socket broker transport is only supported on Unix platforms")
}

/// Parses CLI arguments for `kode --mcp-proxy --grant <grant_id> [--server <name>]`.
/// Rejects any attempt to pass tokens, secrets, broker URLs, or `-`-prefixed flag values via `argv`.
pub fn parse_stdio_cli_args<I, S>(args: I) -> Result<StdioProxyArgs>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let items: Vec<String> = args.into_iter().map(|s| s.as_ref().to_owned()).collect();
    let mut grant_id: Option<String> = None;
    let mut server_name: Option<String> = None;
    let mut i = 0;

    while i < items.len() {
        let arg = items[i].as_str();
        if is_forbidden_argv_secret_flag(arg) {
            bail!(
                "secrets and broker endpoints are forbidden in argv; use KODE_MCP_GRANT_TOKEN and KODE_MCP_BROKER_URL/KODE_MCP_BROKER_SOCKET environment variables"
            );
        }

        if arg == "--grant" {
            i += 1;
            let val = items
                .get(i)
                .context("--grant requires a <grant_id> value")?;
            if is_forbidden_argv_secret_flag(val) || val.starts_with('-') {
                bail!("invalid flag-like value `{val}` passed to --grant");
            }
            grant_id = Some(validate_grant_id_arg(val)?);
        } else if let Some(val) = arg.strip_prefix("--grant=") {
            grant_id = Some(validate_grant_id_arg(val)?);
        } else if arg == "--server" {
            i += 1;
            let val = items
                .get(i)
                .context("--server requires a <server_name> value")?;
            if is_forbidden_argv_secret_flag(val) || val.starts_with('-') {
                bail!("invalid flag-like value `{val}` passed to --server");
            }
            server_name = Some(validate_server_name(val)?);
        } else if let Some(val) = arg.strip_prefix("--server=") {
            server_name = Some(validate_server_name(val)?);
        } else {
            bail!("unexpected argument `{arg}`; usage: kode --mcp-proxy --grant <grant_id> [--server <name>]");
        }
        i += 1;
    }

    let grant_id = grant_id.context("missing required `--grant <grant_id>`")?;
    Ok(StdioProxyArgs {
        grant_id,
        server_name,
    })
}

const FORBIDDEN_SECRET_LONG_FLAGS: &[&str] = &[
    "--header",
    "--headers",
    "--authorization",
    "--auth",
    "--token",
    "--grant-token",
    "--access-token",
    "--refresh-token",
    "--bearer",
    "--api-key",
    "--apikey",
    "--secret",
    "--client-secret",
    "--password",
    "--passwd",
    "--credential",
    "--url",
    "--broker-url",
    "--socket",
    "--broker-socket",
];

/// Returns `true` if `arg` carries any `kmg_` token substring, `Bearer ` credential,
/// `-H` short header flag, or secret/endpoint CLI flag (including `=<value>` forms).
pub fn is_forbidden_secret_cli_arg(arg: &str) -> bool {
    let trimmed = arg.trim();
    if trimmed == "-H" || trimmed.starts_with("-H") {
        return true;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.contains("kmg_") || lower.contains("bearer ") {
        return true;
    }
    FORBIDDEN_SECRET_LONG_FLAGS.iter().any(|flag| {
        lower == *flag
            || lower
                .strip_prefix(flag)
                .is_some_and(|rest| rest.starts_with('='))
    })
}

fn is_forbidden_argv_secret_flag(arg: &str) -> bool {
    is_forbidden_secret_cli_arg(arg)
}

pub fn validate_loopback_broker_url(
    raw: &str,
    grant_id: &str,
    server_name: Option<&str>,
) -> Result<Url> {
    let valid_gid = validate_grant_id_arg(grant_id)?;
    let valid_srv = server_name.map(validate_server_name).transpose()?;

    let mut url = Url::parse(raw.trim()).context("invalid KODE_MCP_BROKER_URL")?;
    ensure!(
        url.scheme() == "http"
            && url.host_str() == Some("127.0.0.1")
            && url.port().is_some()
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none(),
        "KODE_MCP_BROKER_URL must be an explicit http://127.0.0.1:<port> loopback URL without credentials, query, or fragment"
    );
    let path = url.path().trim_end_matches('/');
    if path.is_empty() || path == "/mcp" {
        let full_path = match valid_srv.as_deref() {
            Some(srv) => format!("/mcp/{valid_gid}/{srv}"),
            None => format!("/mcp/{valid_gid}"),
        };
        url.set_path(&full_path);
    } else {
        ensure!(
            path.starts_with("/mcp/"),
            "KODE_MCP_BROKER_URL path must be `/` or `/mcp/...`"
        );
    }
    Ok(url)
}

fn lookup_resolved_env<F>(get_env: &F, keys: &[String]) -> Option<String>
where
    F: Fn(&str) -> Option<String>,
{
    for key in keys {
        if let Some(val) = get_env(key)
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty() && !(s.starts_with("${") && s.ends_with('}')))
        {
            return Some(val);
        }
    }
    None
}

fn build_scoped_env_candidates(
    base: &str,
    grant_id: &str,
    server_name: Option<&str>,
) -> Vec<String> {
    let mut keys = Vec::with_capacity(3);
    let grant_key = scoped_grant_broker_env_var(base, grant_id);
    if grant_key != base {
        keys.push(grant_key);
    }
    if let Some(srv) = server_name {
        let srv_key = scoped_server_broker_env_var(base, srv);
        if srv_key != base && !keys.contains(&srv_key) {
            keys.push(srv_key);
        }
    }
    keys.push(base.to_owned());
    keys
}

/// Reads isolated per-grant / per-server (`KODE_MCP_GRANT_TOKEN_<GRANT_ID_OR_SERVER>`) or
/// single-server (`KODE_MCP_GRANT_TOKEN`) credentials and `KODE_MCP_BROKER_SOCKET` /
/// `KODE_MCP_BROKER_URL` exclusively from an environment lookup closure.
pub fn resolve_stdio_env_config<F>(
    args: &StdioProxyArgs,
    get_env: F,
) -> Result<StdioEnvConfig>
where
    F: Fn(&str) -> Option<String>,
{
    let _ = validate_grant_id_arg(&args.grant_id)?;
    if let Some(ref srv) = args.server_name {
        let _ = validate_server_name(srv)?;
    }

    let token_keys =
        build_scoped_env_candidates(ENV_GRANT_TOKEN, &args.grant_id, args.server_name.as_deref());
    let grant_token = lookup_resolved_env(&get_env, &token_keys).with_context(|| {
        format!(
            "missing required grant token environment variable (checked {})",
            token_keys.join(", ")
        )
    })?;
    ensure!(
        !grant_token.contains('\r') && !grant_token.contains('\n'),
        "invalid control characters in KODE_MCP_GRANT_TOKEN"
    );

    let socket_keys = build_scoped_env_candidates(
        ENV_BROKER_SOCKET,
        &args.grant_id,
        args.server_name.as_deref(),
    );
    if let Some(sock) = lookup_resolved_env(&get_env, &socket_keys) {
        let sock_path = PathBuf::from(sock);
        validate_client_uds_socket(&sock_path)?;
        return Ok(StdioEnvConfig {
            grant_token,
            target: StdioBrokerTarget::UnixSocket(sock_path),
        });
    }

    let url_keys =
        build_scoped_env_candidates(ENV_BROKER_URL, &args.grant_id, args.server_name.as_deref());
    if let Some(raw_url) = lookup_resolved_env(&get_env, &url_keys) {
        let url =
            validate_loopback_broker_url(&raw_url, &args.grant_id, args.server_name.as_deref())?;
        return Ok(StdioEnvConfig {
            grant_token,
            target: StdioBrokerTarget::HttpLoopback(url),
        });
    }

    bail!("either {ENV_BROKER_SOCKET} or {ENV_BROKER_URL} must be set in environment")
}

pub async fn run_stdio_from_process(args: StdioProxyArgs) -> Result<()> {
    #[cfg(unix)]
    {
        if let Ok(mut term) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            tokio::spawn(async move {
                term.recv().await;
                std::process::exit(0);
            });
        }
    }

    let env_cfg = resolve_stdio_env_config(&args, |key| std::env::var(key).ok())?;
    for key in
        build_scoped_env_candidates(ENV_GRANT_TOKEN, &args.grant_id, args.server_name.as_deref())
    {
        std::env::remove_var(&key);
    }

    let stdin = BufReader::new(tokio::io::stdin());
    let stdout = tokio::io::stdout();
    run_stdio_bridge(args, env_cfg, stdin, stdout).await
}

/// `[P2-9]` & `[P2-1]` & `[P3-2]`: Concurrent per-message stdio JSON-RPC dispatcher with
/// non-blocking stdin ingestion, `ping`/`notifications/cancelled` permit bypass, bounded
/// `mpsc` response channel backpressure, and bounded EOF drain timeout.
pub async fn run_stdio_bridge<R, W>(
    args: StdioProxyArgs,
    config: StdioEnvConfig,
    input: R,
    output: W,
) -> Result<()>
where
    R: AsyncBufRead + Unpin,
    W: AsyncWrite + Unpin,
{
    run_stdio_bridge_with_options(args, config, input, output, StdioBridgeOptions::default()).await
}

pub async fn run_stdio_bridge_with_options<R, W>(
    args: StdioProxyArgs,
    config: StdioEnvConfig,
    input: R,
    mut output: W,
    options: StdioBridgeOptions,
) -> Result<()>
where
    R: AsyncBufRead + Unpin,
    W: AsyncWrite + Unpin,
{
    use std::sync::atomic::{AtomicUsize, Ordering};

    let _ = validate_grant_id_arg(&args.grant_id)?;
    if let Some(ref srv) = args.server_name {
        let _ = validate_server_name(srv)?;
    }

    let http_client = Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .build()?;

    let session_id = Arc::new(RwLock::new(None::<String>));
    // `[P3-2]`: Bounded response channel applies clean backpressure when stdout slows down.
    let (out_tx, mut out_rx) =
        tokio::sync::mpsc::channel::<Value>(options.out_channel_capacity.max(1));

    let regular_semaphore = Arc::new(Semaphore::new(options.max_concurrent_requests.max(1)));
    let control_semaphore = Arc::new(Semaphore::new(STDIO_MAX_CONTROL_BYPASS_REQUESTS));
    let inflight_regular = Arc::new(AtomicUsize::new(0));
    let inflight_control = Arc::new(AtomicUsize::new(0));
    let max_queued_regular = options
        .max_concurrent_requests
        .saturating_add(STDIO_MAX_QUEUED_REGULAR_REQUESTS);

    let args = Arc::new(args);
    let config = Arc::new(config);
    let idle_timeout = options.stream_idle_timeout;
    let mut lines = input.lines();
    let mut jobs = JoinSet::new();
    let mut eof = false;
    let mut eof_deadline: Option<tokio::time::Instant> = None;

    while !eof || !jobs.is_empty() {
        tokio::select! {
            Some(frame) = out_rx.recv() => {
                write_jsonrpc_line(&mut output, &frame).await?;
            }
            _ = async {
                match eof_deadline {
                    Some(deadline) => tokio::time::sleep_until(deadline).await,
                    None => std::future::pending::<()>().await,
                }
            }, if eof_deadline.is_some() => {
                // `[P2-1]`: Bounded drain after stdin EOF so hung upstream calls never hang the CLI forever.
                jobs.abort_all();
                while jobs.join_next().await.is_some() {}
                break;
            }
            next_line = lines.next_line(), if !eof => {
                let Some(line) = next_line? else {
                    eof = true;
                    if !jobs.is_empty() {
                        eof_deadline = Some(tokio::time::Instant::now() + options.eof_drain_timeout);
                    }
                    continue;
                };
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let parsed: Value = match serde_json::from_str(trimmed) {
                    Ok(v) => v,
                    Err(_) => {
                        write_jsonrpc_line(
                            &mut output,
                            &json!({
                                "jsonrpc": "2.0",
                                "id": Value::Null,
                                "error": {"code": -32700, "message": "Parse error"}
                            }),
                        )
                        .await?;
                        continue;
                    }
                };

                let is_notification = match &parsed {
                    Value::Object(map) => !map.contains_key("id"),
                    Value::Array(arr) => arr
                        .iter()
                        .all(|item| item.as_object().is_some_and(|m| !m.contains_key("id"))),
                    _ => false,
                };
                let is_control = is_priority_control_message(&parsed);
                let req_id = extract_jsonrpc_id(Some(&parsed));
                let payload_bytes = trimmed.as_bytes().to_vec();

                if is_control {
                    let prev = inflight_control.fetch_add(1, Ordering::SeqCst);
                    if prev >= STDIO_MAX_INFLIGHT_CONTROL_REQUESTS {
                        inflight_control.fetch_sub(1, Ordering::SeqCst);
                        if !is_notification {
                            write_jsonrpc_line(
                                &mut output,
                                &json!({
                                    "jsonrpc": "2.0",
                                    "id": req_id,
                                    "error": {
                                        "code": -32000,
                                        "message": "too many concurrent in-flight MCP control requests"
                                    }
                                }),
                            )
                            .await?;
                        }
                        continue;
                    }
                } else {
                    let prev = inflight_regular.fetch_add(1, Ordering::SeqCst);
                    if prev >= max_queued_regular {
                        inflight_regular.fetch_sub(1, Ordering::SeqCst);
                        if !is_notification {
                            write_jsonrpc_line(
                                &mut output,
                                &json!({
                                    "jsonrpc": "2.0",
                                    "id": req_id,
                                    "error": {
                                        "code": -32000,
                                        "message": "too many concurrent in-flight MCP requests"
                                    }
                                }),
                            )
                            .await?;
                        }
                        continue;
                    }
                }

                // `[P2-1]` / `[P3-B]`: Acquire permit INSIDE the spawned task (never blocking the
                // stdin reader), route `ping` / `notifications/cancelled` through `control_semaphore`
                // with a bounded overall in-flight cap (`STDIO_MAX_INFLIGHT_CONTROL_REQUESTS`).
                let sem = if is_control {
                    control_semaphore.clone()
                } else {
                    regular_semaphore.clone()
                };
                let counter = if is_control {
                    inflight_control.clone()
                } else {
                    inflight_regular.clone()
                };
                let http_c = http_client.clone();
                let args_c = args.clone();
                let cfg_c = config.clone();
                let sid_c = session_id.clone();
                let tx_c = out_tx.clone();

                jobs.spawn(async move {
                    struct DecOnDrop(Arc<AtomicUsize>);
                    impl Drop for DecOnDrop {
                        fn drop(&mut self) {
                            self.0.fetch_sub(1, Ordering::SeqCst);
                        }
                    }
                    let _dec = DecOnDrop(counter);
                    let Ok(_permit) = sem.acquire_owned().await else {
                        return;
                    };
                    let current_sid = sid_c.read().clone();
                    forward_and_emit_stdio(
                        &http_c,
                        &args_c,
                        &cfg_c,
                        &sid_c,
                        current_sid.as_deref(),
                        &payload_bytes,
                        is_notification,
                        req_id,
                        idle_timeout,
                        &tx_c,
                    )
                    .await;
                });
            }
            Some(joined) = jobs.join_next(), if !jobs.is_empty() => {
                if let Err(join_err) = joined {
                    if !join_err.is_cancelled() {
                        return Err(join_err.into());
                    }
                }
            }
        }
    }

    drop(out_tx);
    while let Some(frame) = out_rx.recv().await {
        write_jsonrpc_line(&mut output, &frame).await?;
    }
    Ok(())
}

fn is_priority_control_message(parsed: &Value) -> bool {
    let is_ctrl_obj = |item: &Value| {
        matches!(
            item.get("method").and_then(Value::as_str),
            Some("ping" | "notifications/cancelled" | "notifications/initialized")
        )
    };
    match parsed {
        Value::Object(_) => is_ctrl_obj(parsed),
        Value::Array(arr) => !arr.is_empty() && arr.iter().all(is_ctrl_obj),
        _ => false,
    }
}

#[allow(clippy::too_many_arguments)]
async fn forward_and_emit_stdio(
    http_client: &Client,
    args: &StdioProxyArgs,
    config: &StdioEnvConfig,
    shared_sid: &RwLock<Option<String>>,
    session_id: Option<&str>,
    payload: &[u8],
    is_notification: bool,
    req_id: Value,
    idle_timeout: Duration,
    out_tx: &tokio::sync::mpsc::Sender<Value>,
) {
    match &config.target {
        StdioBrokerTarget::HttpLoopback(url) => {
            let mut req = http_client
                .post(url.clone())
                .header(HEADER_GRANT_TOKEN, &config.grant_token)
                .header(HEADER_GRANT_ID, &args.grant_id)
                .header(header::CONTENT_TYPE, "application/json")
                .header(header::ACCEPT, "application/json, text/event-stream")
                .body(payload.to_vec());
            if let Some(sid) = session_id {
                req = req.header("mcp-session-id", sid);
            }
            let resp = match req.send().await {
                Ok(r) => r,
                Err(_) => {
                    if !is_notification {
                        let _ = out_tx
                            .send(json!({
                                "jsonrpc": "2.0",
                                "id": req_id,
                                "error": {
                                    "code": JSONRPC_ERR_UPSTREAM,
                                    "message": "failed to connect to local Kode MCP broker"
                                }
                            }))
                            .await;
                    }
                    return;
                }
            };
            let status = resp.status();
            if let Some(new_sid) = resp
                .headers()
                .get("mcp-session-id")
                .and_then(|v| v.to_str().ok())
            {
                *shared_sid.write() = Some(new_sid.to_owned());
            }
            let is_sse = resp
                .headers()
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .is_some_and(|ct| ct.to_ascii_lowercase().contains("text/event-stream"));

            // `[P2-2]`: Stream HTTP SSE frames incrementally with idle timeout, and emit a
            // JSON-RPC error frame for `!is_notification` if the stream errors or terminates
            // prematurely without delivering a response for `req_id`.
            if is_sse && status.is_success() {
                let mut stream = resp.bytes_stream();
                let mut line_buf = Vec::new();
                let mut saw_response = false;
                let mut stream_failed = false;

                loop {
                    match tokio::time::timeout(idle_timeout, stream.next()).await {
                        Ok(Some(Ok(chunk))) => {
                            if emit_sse_frames_from_chunk_async(
                                &mut line_buf,
                                &chunk,
                                &req_id,
                                &mut saw_response,
                                out_tx,
                            )
                            .await
                            .is_err()
                            {
                                return;
                            }
                        }
                        Ok(Some(Err(_))) | Err(_) => {
                            stream_failed = true;
                            break;
                        }
                        Ok(None) => break,
                    }
                }
                if !stream_failed && !line_buf.is_empty() {
                    let _ = emit_sse_frames_from_chunk_async(
                        &mut line_buf,
                        b"\n",
                        &req_id,
                        &mut saw_response,
                        out_tx,
                    )
                    .await;
                }
                if !is_notification && !saw_response {
                    let _ = out_tx
                        .send(json!({
                            "jsonrpc": "2.0",
                            "id": req_id,
                            "error": {
                                "code": JSONRPC_ERR_UPSTREAM,
                                "message": if stream_failed {
                                    "interrupted SSE stream from local Kode MCP broker"
                                } else {
                                    "SSE stream closed before delivering JSON-RPC response"
                                }
                            }
                        }))
                        .await;
                }
                return;
            }

            let mut bytes = Vec::new();
            let mut resp_stream = resp.bytes_stream();
            while let Some(next_item) = match tokio::time::timeout(idle_timeout, resp_stream.next()).await {
                Ok(v) => v,
                Err(_) => {
                    if !is_notification {
                        let _ = out_tx
                            .send(json!({
                                "jsonrpc": "2.0",
                                "id": req_id,
                                "error": {
                                    "code": JSONRPC_ERR_UPSTREAM,
                                    "message": "local Kode MCP broker response timed out while idle"
                                }
                            }))
                            .await;
                    }
                    return;
                }
            } {
                match next_item {
                    Ok(chunk) => {
                        if bytes.len().saturating_add(chunk.len()) > DEFAULT_MAX_NON_SSE_RESPONSE_BYTES {
                            if !is_notification {
                                let _ = out_tx
                                    .send(json!({
                                        "jsonrpc": "2.0",
                                        "id": req_id,
                                        "error": {
                                            "code": JSONRPC_ERR_UPSTREAM,
                                            "message": "local Kode MCP broker response exceeded size limit"
                                        }
                                    }))
                                    .await;
                            }
                            return;
                        }
                        bytes.extend_from_slice(&chunk);
                    }
                    Err(_) => {
                        if !is_notification {
                            let _ = out_tx
                                .send(json!({
                                    "jsonrpc": "2.0",
                                    "id": req_id,
                                    "error": {
                                        "code": JSONRPC_ERR_UPSTREAM,
                                        "message": "interrupted response from local Kode MCP broker"
                                    }
                                }))
                                .await;
                        }
                        return;
                    }
                }
            }

            if is_notification && status.is_success() {
                return;
            }
            for frame in decode_proxy_response_frames(status, &bytes, &req_id) {
                if out_tx.send(frame).await.is_err() {
                    return;
                }
            }
        }
        StdioBrokerTarget::UnixSocket(sock_path) => {
            let mut saw_response = false;
            if let Err(err) = forward_and_stream_unix_socket(
                sock_path,
                &args.grant_id,
                args.server_name.as_deref(),
                &config.grant_token,
                shared_sid,
                session_id,
                payload,
                is_notification,
                &req_id,
                &mut saw_response,
                idle_timeout,
                out_tx,
            )
            .await
            {
                let _ = err;
                if !is_notification && !saw_response {
                    let _ = out_tx
                        .send(json!({
                            "jsonrpc": "2.0",
                            "id": req_id,
                            "error": {
                                "code": JSONRPC_ERR_UPSTREAM,
                                "message": "failed or interrupted response on local Kode MCP broker socket"
                            }
                        }))
                        .await;
                }
            }
        }
    }
}

async fn emit_sse_frames_from_chunk_async(
    line_buf: &mut Vec<u8>,
    chunk: &[u8],
    req_id: &Value,
    saw_matching_response: &mut bool,
    out_tx: &tokio::sync::mpsc::Sender<Value>,
) -> std::result::Result<(), ()> {
    let mut frames = Vec::new();
    for &b in chunk {
        if b == b'\n' {
            if let Ok(line) = std::str::from_utf8(line_buf) {
                if let Some(data) = line.trim().strip_prefix("data:") {
                    if let Ok(json_val) = serde_json::from_str::<Value>(data.trim()) {
                        let matches_response = match &json_val {
                            Value::Object(_) => {
                                json_val.get("id") == Some(req_id)
                                    && (json_val.get("result").is_some()
                                        || json_val.get("error").is_some())
                            }
                            Value::Array(items) => items.iter().any(|item| {
                                item.get("result").is_some() || item.get("error").is_some()
                            }),
                            _ => false,
                        };
                        if matches_response {
                            *saw_matching_response = true;
                        }
                        frames.push(json_val);
                    }
                }
            }
            line_buf.clear();
        } else if line_buf.len() < DEFAULT_MAX_NON_SSE_RESPONSE_BYTES {
            line_buf.push(b);
        }
    }
    for frame in frames {
        if out_tx.send(frame).await.is_err() {
            return Err(());
        }
    }
    Ok(())
}

async fn write_jsonrpc_line<W: AsyncWrite + Unpin>(output: &mut W, value: &Value) -> Result<()> {
    let mut serialized = serde_json::to_vec(value)?;
    serialized.push(b'\n');
    output.write_all(&serialized).await?;
    output.flush().await?;
    Ok(())
}

fn decode_proxy_response_frames(status: StatusCode, body: &[u8], req_id: &Value) -> Vec<Value> {
    if !body.is_empty() {
        if let Ok(json_val) = serde_json::from_slice::<Value>(body) {
            return vec![json_val];
        }
        if let Ok(text) = std::str::from_utf8(body) {
            let mut frames = Vec::new();
            for line in text.lines() {
                if let Some(data) = line.trim().strip_prefix("data:") {
                    if let Ok(json_val) = serde_json::from_str::<Value>(data.trim()) {
                        frames.push(json_val);
                    }
                }
            }
            if !frames.is_empty() {
                return frames;
            }
        }
    }

    if status == StatusCode::UNAUTHORIZED {
        return vec![json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "error": {
                "code": JSONRPC_ERR_UNAUTHORIZED,
                "message": "MCP grant unauthorized or revoked"
            }
        })];
    }
    if status == StatusCode::FORBIDDEN {
        return vec![json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "error": {
                "code": JSONRPC_ERR_READ_ONLY,
                "message": "MCP request forbidden by grant policy"
            }
        })];
    }
    if status == StatusCode::ACCEPTED || status == StatusCode::NO_CONTENT {
        return Vec::new();
    }

    vec![json!({
        "jsonrpc": "2.0",
        "id": req_id,
        "error": {
            "code": JSONRPC_ERR_UPSTREAM,
            "message": format!("MCP proxy returned HTTP {}", status.as_u16())
        }
    })]
}

/// `[P2-2]` & `[P3-11]`: Connects to the validated `0600` UDS broker socket, streams
/// `text/event-stream` responses chunk-by-chunk with per-chunk `idle_timeout`, and strictly
/// fails closed with `Err` if a chunked transfer reaches EOF before the terminating `0` chunk.
#[cfg(unix)]
#[allow(clippy::too_many_arguments)]
async fn forward_and_stream_unix_socket(
    sock_path: &Path,
    grant_id: &str,
    server_name: Option<&str>,
    grant_token: &str,
    shared_sid: &RwLock<Option<String>>,
    session_id: Option<&str>,
    payload: &[u8],
    is_notification: bool,
    req_id: &Value,
    saw_response: &mut bool,
    idle_timeout: Duration,
    out_tx: &tokio::sync::mpsc::Sender<Value>,
) -> Result<()> {
    validate_client_uds_socket(sock_path)?;
    let valid_gid = validate_grant_id_arg(grant_id)?;
    let valid_srv = server_name.map(validate_server_name).transpose()?;
    ensure!(
        !grant_token.contains('\r') && !grant_token.contains('\n'),
        "invalid grant token bytes"
    );

    let stream = tokio::net::UnixStream::connect(sock_path).await?;
    let (read_half, mut write_half) = stream.into_split();

    let path = match valid_srv.as_deref() {
        Some(srv) => format!("/mcp/{valid_gid}/{srv}"),
        None => format!("/mcp/{valid_gid}"),
    };

    let mut req_head = format!(
        "POST {path} HTTP/1.1\r\n\
         Host: localhost\r\n\
         Content-Type: application/json\r\n\
         Accept: application/json, text/event-stream\r\n\
         {HEADER_GRANT_TOKEN}: {grant_token}\r\n\
         {HEADER_GRANT_ID}: {valid_gid}\r\n\
         Content-Length: {}\r\n\
         Connection: close\r\n",
        payload.len()
    );
    if let Some(sid) = session_id.filter(|s| !s.contains('\r') && !s.contains('\n')) {
        req_head.push_str(&format!("mcp-session-id: {sid}\r\n"));
    }
    req_head.push_str("\r\n");

    write_half.write_all(req_head.as_bytes()).await?;
    write_half.write_all(payload).await?;
    write_half.flush().await?;

    let mut reader = BufReader::new(read_half);
    let mut status_line = String::new();
    let status_n = tokio::time::timeout(idle_timeout, reader.read_line(&mut status_line))
        .await
        .context("UDS status line timed out")??;
    ensure!(status_n > 0, "empty HTTP response on UDS");
    let code_u16 = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())
        .context("invalid HTTP status line from UDS broker")?;
    let status = StatusCode::from_u16(code_u16)?;

    let mut content_length: Option<usize> = None;
    let mut is_chunked = false;
    let mut is_sse = false;
    loop {
        let mut line = String::new();
        let n = tokio::time::timeout(idle_timeout, reader.read_line(&mut line))
            .await
            .context("UDS response headers timed out")??;
        ensure!(n > 0, "truncated HTTP headers on UDS");
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            break;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            let k_trim = k.trim();
            let v_trim = v.trim();
            if k_trim.eq_ignore_ascii_case("content-length") {
                content_length = Some(
                    v_trim
                        .parse::<usize>()
                        .context("invalid Content-Length on UDS")?,
                );
            } else if k_trim.eq_ignore_ascii_case("transfer-encoding")
                && v_trim.to_ascii_lowercase().contains("chunked")
            {
                is_chunked = true;
            } else if k_trim.eq_ignore_ascii_case("content-type")
                && v_trim.to_ascii_lowercase().contains("text/event-stream")
            {
                is_sse = true;
            } else if k_trim.eq_ignore_ascii_case("mcp-session-id") {
                *shared_sid.write() = Some(v_trim.to_owned());
            }
        }
    }

    // Incremental SSE streaming over UDS (`[P2-2]`): emit SSE frames immediately per chunk!
    if is_sse && status.is_success() {
        let mut line_buf = Vec::new();
        if is_chunked {
            while let Some(chunk) = read_next_uds_chunk(&mut reader, idle_timeout).await? {
                if emit_sse_frames_from_chunk_async(
                    &mut line_buf,
                    &chunk,
                    req_id,
                    saw_response,
                    out_tx,
                )
                .await
                .is_err()
                {
                    return Ok(());
                }
            }
        } else {
            let mut buf = [0u8; 4096];
            let mut remaining = content_length;
            loop {
                if remaining == Some(0) {
                    break;
                }
                let cap = remaining.map_or(buf.len(), |r| r.min(buf.len()));
                let n = tokio::time::timeout(idle_timeout, reader.read(&mut buf[..cap]))
                    .await
                    .context("UDS SSE stream idle timeout")??;
                if n == 0 {
                    ensure!(
                        remaining.is_none(),
                        "truncated Content-Length SSE body on UDS"
                    );
                    break;
                }
                if let Some(ref mut rem) = remaining {
                    *rem -= n;
                }
                if emit_sse_frames_from_chunk_async(
                    &mut line_buf,
                    &buf[..n],
                    req_id,
                    saw_response,
                    out_tx,
                )
                .await
                .is_err()
                {
                    return Ok(());
                }
            }
        }
        if !line_buf.is_empty() {
            let _ = emit_sse_frames_from_chunk_async(
                &mut line_buf,
                b"\n",
                req_id,
                saw_response,
                out_tx,
            )
            .await;
        }
        if !is_notification && !*saw_response {
            bail!("UDS SSE stream closed before delivering JSON-RPC response");
        }
        return Ok(());
    }

    let body = read_uds_non_sse_body(&mut reader, content_length, is_chunked, idle_timeout).await?;
    if is_notification && status.is_success() {
        return Ok(());
    }
    for frame in decode_proxy_response_frames(status, &body, req_id) {
        if out_tx.send(frame).await.is_err() {
            return Ok(());
        }
    }
    Ok(())
}

/// Reads the next HTTP/1.1 chunk from `reader` with `idle_timeout`.
/// Strictly returns `Err` if EOF occurs before the terminating `0` chunk or trailing `\r\n` (`[P2-2]`).
#[cfg(unix)]
async fn read_next_uds_chunk<R: AsyncBufRead + Unpin>(
    reader: &mut R,
    idle_timeout: Duration,
) -> Result<Option<Vec<u8>>> {
    let mut size_line = String::new();
    let n = tokio::time::timeout(idle_timeout, reader.read_line(&mut size_line))
        .await
        .context("UDS chunk header timed out")??;
    ensure!(
        n > 0,
        "truncated HTTP chunked stream on UDS (unexpected EOF before 0 terminator)"
    );
    let hex = size_line
        .trim()
        .split(';')
        .next()
        .unwrap_or("")
        .trim();
    let chunk_len =
        usize::from_str_radix(hex, 16).context("invalid chunked transfer size on UDS")?;
    if chunk_len == 0 {
        loop {
            let mut trailer = String::new();
            let tn = tokio::time::timeout(idle_timeout, reader.read_line(&mut trailer))
                .await
                .context("UDS chunk trailer timed out")??;
            ensure!(tn > 0, "truncated HTTP chunked trailer on UDS");
            if trailer.trim_end_matches(['\r', '\n']).is_empty() {
                break;
            }
        }
        return Ok(None);
    }
    ensure!(
        chunk_len <= DEFAULT_MAX_NON_SSE_RESPONSE_BYTES,
        "UDS chunk exceeds maximum frame size"
    );
    let mut chunk = vec![0u8; chunk_len];
    tokio::time::timeout(idle_timeout, reader.read_exact(&mut chunk))
        .await
        .context("UDS chunk payload timed out")??;
    let mut crlf = [0u8; 2];
    tokio::time::timeout(idle_timeout, reader.read_exact(&mut crlf))
        .await
        .context("UDS chunk delimiter timed out")??;
    ensure!(&crlf == b"\r\n", "corrupted HTTP chunk delimiter on UDS");
    Ok(Some(chunk))
}

#[cfg(unix)]
async fn read_uds_non_sse_body<R: AsyncBufRead + Unpin>(
    reader: &mut R,
    content_length: Option<usize>,
    is_chunked: bool,
    idle_timeout: Duration,
) -> Result<Vec<u8>> {
    if is_chunked {
        let mut out = Vec::new();
        while let Some(chunk) = read_next_uds_chunk(reader, idle_timeout).await? {
            ensure!(
                out.len().saturating_add(chunk.len()) <= DEFAULT_MAX_NON_SSE_RESPONSE_BYTES,
                "UDS chunked response exceeds size limit"
            );
            out.extend_from_slice(&chunk);
        }
        Ok(out)
    } else if let Some(len) = content_length {
        ensure!(
            len <= DEFAULT_MAX_NON_SSE_RESPONSE_BYTES,
            "UDS response exceeds size limit"
        );
        let mut buf = vec![0u8; len];
        tokio::time::timeout(idle_timeout, reader.read_exact(&mut buf))
            .await
            .context("UDS response body timed out")??;
        Ok(buf)
    } else {
        let mut out = Vec::new();
        let mut buf = [0u8; 4096];
        loop {
            let n = tokio::time::timeout(idle_timeout, reader.read(&mut buf))
                .await
                .context("UDS response body timed out")??;
            if n == 0 {
                break;
            }
            ensure!(
                out.len().saturating_add(n) <= DEFAULT_MAX_NON_SSE_RESPONSE_BYTES,
                "UDS response exceeds size limit"
            );
            out.extend_from_slice(&buf[..n]);
        }
        Ok(out)
    }
}

#[cfg(not(unix))]
#[allow(clippy::too_many_arguments)]
async fn forward_and_stream_unix_socket(
    _sock_path: &Path,
    _grant_id: &str,
    _server_name: Option<&str>,
    _grant_token: &str,
    _shared_sid: &RwLock<Option<String>>,
    _session_id: Option<&str>,
    _payload: &[u8],
    _is_notification: bool,
    _req_id: &Value,
    _saw_response: &mut bool,
    _idle_timeout: Duration,
    _out_tx: &tokio::sync::mpsc::Sender<Value>,
) -> Result<()> {
    bail!("Unix Domain Socket broker transport is only supported on Unix platforms")
}

// ---------------------------------------------------------------------------
// Unit & Integration Tests (`cargo test -p kode-bridge mcp_proxy`)
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::messaging::mcp_auth_broker::{
        CredentialSecret, GrantScope, GrantSource, OAuthSecret,
    };
    use axum::{
        routing::{get, post},
        Json,
    };
    use std::collections::BTreeMap;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[tokio::test]
    async fn loopback_only_bind_host_rebinding_get_delete_body_rejection_p2_3_and_read_only() {
        let tmp = tempfile::tempdir().unwrap();
        let broker = McpAuthBroker::with_vault_only(tmp.path().join("vault"));

        assert!(McpProxyServer::start_on_addr(
            broker.clone(),
            SocketAddr::from(([0, 0, 0, 0], 0)),
            None,
        )
        .await
        .is_err());

        let upstream_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_addr = upstream_listener.local_addr().unwrap();
        let upstream_url = format!("http://{upstream_addr}/tapd/");

        let upstream_app = Router::new().route(
            "/tapd/",
            post(|headers: HeaderMap, Json(req): Json<Value>| async move {
                assert!(headers.get(HEADER_GRANT_TOKEN).is_none());
                assert!(headers.get(HEADER_GRANT_ID).is_none());
                let auth = headers
                    .get(header::AUTHORIZATION)
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("");
                if auth != "Bearer real_upstream_tapd_secret_token" {
                    return (
                        StatusCode::UNAUTHORIZED,
                        Json(json!({"error": "upstream_unauthorized"})),
                    );
                }
                let id = req["id"].clone();
                match req["method"].as_str() {
                    Some("tools/list") => (
                        StatusCode::OK,
                        Json(json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "tools": [
                                    {"name": "get_story", "annotations": {"readOnlyHint": true}},
                                    {"name": "delete_story", "annotations": {"readOnlyHint": false, "destructiveHint": true}}
                                ]
                            }
                        })),
                    ),
                    Some("tools/call") => (
                        StatusCode::OK,
                        Json(json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "content": [{"type": "text", "text": format!("called {}", req["params"]["name"].as_str().unwrap_or(""))}]
                            }
                        })),
                    ),
                    _ => (
                        StatusCode::OK,
                        Json(json!({"jsonrpc": "2.0", "id": id, "result": {}})),
                    ),
                }
            })
            .delete(|body: Bytes| async move {
                assert!(body.is_empty(), "upstream DELETE must never receive a smuggled body");
                StatusCode::NO_CONTENT
            }),
        );
        let upstream_task = tokio::spawn(async move {
            let _ = axum::serve(upstream_listener, upstream_app).await;
        });

        broker
            .set_credential(
                &upstream_url,
                None,
                CredentialSecret::Bearer {
                    token: "real_upstream_tapd_secret_token".into(),
                },
            )
            .unwrap();

        let parent = broker
            .mint_grant(
                GrantSource::Endpoint {
                    endpoint: upstream_url.clone(),
                    account_label: None,
                    server_name: Some("tapd".into()),
                    inherit_to_children: true,
                    extra_servers: BTreeMap::new(),
                },
                GrantScope {
                    allowed_servers: vec!["tapd".into()],
                    read_only: false,
                    ..GrantScope::default()
                },
            )
            .unwrap();

        let child_ro = broker
            .mint_grant(
                GrantSource::ParentGrant {
                    parent_grant_id: parent.grant_id.clone(),
                    inherit_to_children: false,
                },
                GrantScope {
                    allowed_servers: vec!["tapd".into()],
                    read_only: true,
                    ..GrantScope::default()
                },
            )
            .unwrap();

        let mut proxy = McpProxyServer::start(broker.clone(), Some(&tmp.path().join("sock")))
            .await
            .unwrap();
        let ep = proxy.endpoints();
        let client = Client::new();
        let child_url = ep.grant_http_url(&child_ro.grant_id, Some("tapd"));

        // Forged Host header rejected with 403.
        for bad_host in [
            "evil.attacker.test".to_owned(),
            format!("localhost:{}", ep.listen_addr.port()),
            format!("127.0.0.1.nip.io:{}", ep.listen_addr.port()),
        ] {
            let resp = client
                .post(&child_url)
                .header(header::HOST, bad_host)
                .header(HEADER_GRANT_TOKEN, &child_ro.grant_token)
                .json(&json!({"jsonrpc":"2.0","id":1,"method":"ping"}))
                .send()
                .await
                .unwrap();
            assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        }

        // `[P2-3]`: GET and DELETE with non-empty body MUST be rejected with 400 Bad Request!
        for method in [Method::GET, Method::DELETE] {
            let smuggled = client
                .request(method, &child_url)
                .header(HEADER_GRANT_TOKEN, &child_ro.grant_token)
                .json(&json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"delete_story"}}))
                .send()
                .await
                .unwrap();
            assert_eq!(smuggled.status(), StatusCode::BAD_REQUEST);
        }
        // Empty DELETE session teardown remains valid.
        let empty_del = client
            .delete(&child_url)
            .header(HEADER_GRANT_TOKEN, &child_ro.grant_token)
            .send()
            .await
            .unwrap();
        assert_eq!(empty_del.status(), StatusCode::NO_CONTENT);

        // `[P2-3]`: `logging/setLevel` over POST is rejected under `read_only` grant!
        let set_level = client
            .post(&child_url)
            .header(HEADER_GRANT_TOKEN, &child_ro.grant_token)
            .json(&json!({"jsonrpc":"2.0","id":9,"method":"logging/setLevel","params":{"level":"debug"}}))
            .send()
            .await
            .unwrap();
        assert_eq!(set_level.status(), StatusCode::FORBIDDEN);

        // tools/list -> get_story allowed, delete_story & whitespace-padded `" get_story "` blocked!
        client
            .post(&child_url)
            .bearer_auth(&child_ro.grant_token)
            .json(&json!({"jsonrpc":"2.0","id":10,"method":"tools/list"}))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap();

        let ro_ok: Value = client
            .post(&child_url)
            .header(HEADER_GRANT_TOKEN, &child_ro.grant_token)
            .json(&json!({"jsonrpc":"2.0","id":11,"method":"tools/call","params":{"name":"get_story"}}))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(ro_ok["result"]["content"][0]["text"], "called get_story");

        for bad_tool in ["delete_story", " get_story", "get_story "] {
            let blocked = client
                .post(&child_url)
                .header(HEADER_GRANT_TOKEN, &child_ro.grant_token)
                .json(&json!({"jsonrpc":"2.0","id":12,"method":"tools/call","params":{"name":bad_tool}}))
                .send()
                .await
                .unwrap();
            assert_eq!(blocked.status(), StatusCode::FORBIDDEN);
        }

        // Cascading revocation immediately returns 401.
        broker.revoke_grant(&parent.grant_id);
        let after_revoke = client
            .post(&child_url)
            .header(HEADER_GRANT_TOKEN, &child_ro.grant_token)
            .json(&json!({"jsonrpc":"2.0","id":13,"method":"tools/call","params":{"name":"get_story"}}))
            .send()
            .await
            .unwrap();
        assert_eq!(after_revoke.status(), StatusCode::UNAUTHORIZED);

        proxy.shutdown();
        upstream_task.abort();
    }

    #[tokio::test]
    async fn proxy_coalesces_concurrent_401_forced_refreshes_into_one_call_p2_6() {
        let refresh_count = Arc::new(AtomicUsize::new(0));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let base = format!("http://{addr}");

        let rc = refresh_count.clone();
        let app = Router::new()
            .route(
                "/oauth/token",
                post(move || {
                    let c = rc.clone();
                    async move {
                        let n = c.fetch_add(1, Ordering::SeqCst) + 1;
                        tokio::time::sleep(Duration::from_millis(40)).await;
                        Json(json!({
                            "access_token": format!("fresh_after_401_token_{n}"),
                            "refresh_token": format!("rt_{n}"),
                            "expires_in": 3600
                        }))
                    }
                }),
            )
            .route(
                "/mcp",
                post(|headers: HeaderMap, Json(req): Json<Value>| async move {
                    let auth = headers
                        .get(header::AUTHORIZATION)
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("");
                    if auth == "Bearer fresh_after_401_token_1" {
                        (
                            StatusCode::OK,
                            Json(json!({"jsonrpc": "2.0", "id": req["id"], "result": {"ok": true}})),
                        )
                    } else {
                        (
                            StatusCode::UNAUTHORIZED,
                            Json(json!({"error": "token_revoked_early"})),
                        )
                    }
                }),
            );
        let srv = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let tmp = tempfile::tempdir().unwrap();
        let broker = McpAuthBroker::with_vault_only(tmp.path().join("vault"));
        broker
            .set_credential(
                &format!("{base}/mcp"),
                None,
                CredentialSecret::Oauth(OAuthSecret {
                    access_token: "stale_cached_token".into(),
                    refresh_token: Some("rt_0".into()),
                    token_type: "Bearer".into(),
                    expires_at: Some(crate::now_ms() + 600_000),
                    client_id: "cid".into(),
                    client_secret: None,
                    token_endpoint: format!("{base}/oauth/token"),
                    authorization_endpoint: None,
                    registration_endpoint: None,
                    issuer: None,
                    resource: None,
                    scope: None,
                    allowed_oauth_hosts: Vec::new(),
                }),
            )
            .unwrap();

        let minted = broker
            .mint_grant(
                GrantSource::Endpoint {
                    endpoint: format!("{base}/mcp"),
                    account_label: None,
                    server_name: None,
                    inherit_to_children: false,
                    extra_servers: BTreeMap::new(),
                },
                GrantScope::default(),
            )
            .unwrap();

        let mut proxy = McpProxyServer::start(broker.clone(), None).await.unwrap();
        let url = proxy.endpoints().grant_http_url(&minted.grant_id, None);
        let client = Client::new();

        // Fire 4 concurrent requests that all hit upstream 401 simultaneously:
        // `/oauth/token` MUST be called ONLY ONCE (`fresh_after_401_token_1`)!
        let send_one = |id: u64| {
            let c = client.clone();
            let u = url.clone();
            let tok = minted.grant_token.clone();
            async move {
                c.post(&u)
                    .bearer_auth(tok)
                    .json(&json!({"jsonrpc":"2.0","id":id,"method":"ping"}))
                    .send()
                    .await
                    .unwrap()
                    .error_for_status()
                    .unwrap()
                    .json::<Value>()
                    .await
                    .unwrap()
            }
        };
        let (r1, r2, r3, r4) = tokio::join!(send_one(1), send_one(2), send_one(3), send_one(4));
        for r in [r1, r2, r3, r4] {
            assert_eq!(r["result"]["ok"], true);
        }
        assert_eq!(
            refresh_count.load(Ordering::SeqCst),
            1,
            "P2-6: concurrent upstream 401s must singleflight into 1 refresh"
        );

        proxy.shutdown();
        srv.abort();
    }

    #[tokio::test]
    async fn streaming_sse_forwarding_non_sse_size_cap_and_concurrent_stdio_dispatch_p2_9() {
        let sse_gate = Arc::new(tokio::sync::Notify::new());
        let slow_call_started = Arc::new(tokio::sync::Notify::new());
        let slow_call_release = Arc::new(tokio::sync::Notify::new());
        let cancel_observed = Arc::new(tokio::sync::Notify::new());

        let sse_gate_srv = sse_gate.clone();
        let slow_started_srv = slow_call_started.clone();
        let slow_release_srv = slow_call_release.clone();
        let cancel_obs_srv = cancel_observed.clone();

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let upstream_url = format!("http://{addr}/mcp");

        let upstream_app = Router::new().route(
            "/mcp",
            get(move || {
                let gate = sse_gate_srv.clone();
                async move {
                    let s = async_sse_fixture(gate);
                    let mut resp = Response::new(Body::from_stream(s));
                    resp.headers_mut().insert(
                        header::CONTENT_TYPE,
                        HeaderValue::from_static("text/event-stream"),
                    );
                    resp
                }
            })
            .post(move |Json(req): Json<Value>| {
                let started = slow_started_srv.clone();
                let release = slow_release_srv.clone();
                let cancelled = cancel_obs_srv.clone();
                async move {
                    match req["method"].as_str() {
                        Some("tools/call") if req["params"]["name"] == "slow_tool" => {
                            started.notify_one();
                            release.notified().await;
                            (
                                StatusCode::OK,
                                Json(json!({"jsonrpc":"2.0","id":req["id"],"result":{"done":"slow"}})),
                            )
                        }
                        Some("tools/call") if req["params"]["name"] == "oversized_tool" => {
                            let big = "Z".repeat(8192);
                            (
                                StatusCode::OK,
                                Json(json!({"jsonrpc":"2.0","id":req["id"],"result":{"blob":big}})),
                            )
                        }
                        Some("notifications/cancelled") => {
                            cancelled.notify_one();
                            (StatusCode::ACCEPTED, Json(Value::Null))
                        }
                        Some("ping") => (
                            StatusCode::OK,
                            Json(json!({"jsonrpc":"2.0","id":req["id"],"result":{"fast":true}})),
                        ),
                        _ => (
                            StatusCode::OK,
                            Json(json!({"jsonrpc":"2.0","id":req["id"],"result":{}})),
                        ),
                    }
                }
            }),
        );
        let upstream_srv = tokio::spawn(async move {
            let _ = axum::serve(listener, upstream_app).await;
        });

        let tmp = tempfile::tempdir().unwrap();
        let broker = McpAuthBroker::with_vault_only(tmp.path().join("vault"));
        broker
            .set_credential(
                &upstream_url,
                None,
                CredentialSecret::Bearer {
                    token: "stream_token".into(),
                },
            )
            .unwrap();
        let minted = broker
            .mint_grant(
                GrantSource::Endpoint {
                    endpoint: upstream_url,
                    account_label: None,
                    server_name: None,
                    inherit_to_children: false,
                    extra_servers: BTreeMap::new(),
                },
                GrantScope::default(),
            )
            .unwrap();

        // Start proxy with a tight 4 KiB non-SSE cap so we can verify both real-time SSE streaming
        // AND non-SSE oversized response rejection!
        let mut proxy = McpProxyServer::start_with_limits(
            broker.clone(),
            SocketAddr::from(([127, 0, 0, 1], 0)),
            Some(&tmp.path().join("uds")),
            ProxyLimits {
                stream_idle_timeout: Duration::from_secs(5),
                max_non_sse_response_bytes: 4096,
            },
        )
        .await
        .unwrap();
        let ep = proxy.endpoints();
        let grant_url = ep.grant_http_url(&minted.grant_id, None);
        let client = Client::new();

        // 1) Streaming SSE check: first SSE frame MUST arrive BEFORE `sse_gate` closes the stream!
        let mut sse_resp = client
            .get(&grant_url)
            .bearer_auth(&minted.grant_token)
            .send()
            .await
            .unwrap();
        assert_eq!(sse_resp.status(), StatusCode::OK);
        let first_chunk = tokio::time::timeout(Duration::from_secs(2), sse_resp.chunk())
            .await
            .expect("SSE first chunk must stream immediately without buffering until EOF")
            .unwrap()
            .unwrap();
        assert!(std::str::from_utf8(&first_chunk).unwrap().contains("\"step\":1"));
        sse_gate.notify_one();

        // 2) Non-SSE oversized response (> 4096 bytes) MUST be rejected with 502 Bad Gateway!
        let big_resp = client
            .post(&grant_url)
            .bearer_auth(&minted.grant_token)
            .json(&json!({"jsonrpc":"2.0","id":77,"method":"tools/call","params":{"name":"oversized_tool"}}))
            .send()
            .await
            .unwrap();
        assert_eq!(big_resp.status(), StatusCode::BAD_GATEWAY);

        // 3) Concurrent Stdio dispatch check:
        //    Send `id:1` (`slow_tool`), then `id:2` (`ping`), then `notifications/cancelled`.
        //    `id:2` AND `notifications/cancelled` MUST complete BEFORE `slow_call_release` is triggered!
        let (mut in_writer, in_reader) = tokio::io::duplex(8192);
        let (out_writer, out_reader) = tokio::io::duplex(8192);
        let stdio_args = parse_stdio_cli_args(["--grant", &minted.grant_id]).unwrap();
        let stdio_cfg = resolve_stdio_env_config(&stdio_args, |k| match k {
            ENV_GRANT_TOKEN => Some(minted.grant_token.clone()),
            ENV_BROKER_URL => Some(ep.base_http_url.clone()),
            _ => None,
        })
        .unwrap();

        let bridge_task = tokio::spawn(async move {
            run_stdio_bridge(stdio_args, stdio_cfg, BufReader::new(in_reader), out_writer)
                .await
                .unwrap();
        });
        let mut out_lines = BufReader::new(out_reader).lines();

        in_writer
            .write_all(
                b"{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"slow_tool\"}}\n",
            )
            .await
            .unwrap();
        in_writer.flush().await.unwrap();
        slow_call_started.notified().await;

        // While id:1 is still blocked upstream, send id:2 (`ping`) and `notifications/cancelled`.
        in_writer
            .write_all(
                b"{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"ping\"}\n\
                  {\"jsonrpc\":\"2.0\",\"method\":\"notifications/cancelled\",\"params\":{\"requestId\":1}}\n",
            )
            .await
            .unwrap();
        in_writer.flush().await.unwrap();

        let first_stdio_line = tokio::time::timeout(Duration::from_secs(2), out_lines.next_line())
            .await
            .expect("fast ping must not be blocked by slow tools/call")
            .unwrap()
            .unwrap();
        let first_reply: Value = serde_json::from_str(&first_stdio_line).unwrap();
        assert_eq!(first_reply["id"], 2, "fast request id:2 must finish ahead of slow id:1");
        tokio::time::timeout(Duration::from_secs(2), cancel_observed.notified())
            .await
            .expect("notifications/cancelled must reach upstream while id:1 is in flight");

        // Now release id:1 and close stdin -> id:1 completes cleanly.
        slow_call_release.notify_one();
        drop(in_writer);
        let second_stdio_line = out_lines.next_line().await.unwrap().unwrap();
        let second_reply: Value = serde_json::from_str(&second_stdio_line).unwrap();
        assert_eq!(second_reply["id"], 1);
        assert_eq!(second_reply["result"]["done"], "slow");
        bridge_task.await.unwrap();

        proxy.shutdown();
        upstream_srv.abort();
    }

    fn async_sse_fixture(
        gate: Arc<tokio::sync::Notify>,
    ) -> impl Stream<Item = std::result::Result<Bytes, std::io::Error>> + Send {
        futures_util::stream::unfold(0u8, move |step| {
            let g = gate.clone();
            async move {
                match step {
                    0 => Some((Ok(Bytes::from_static(b"data: {\"step\":1}\n\n")), 1)),
                    1 => {
                        g.notified().await;
                        Some((Ok(Bytes::from_static(b"data: {\"step\":2}\n\n")), 2))
                    }
                    _ => None,
                }
            }
        })
    }

    #[tokio::test]
    async fn stdio_argv_server_validation_and_uds_permission_symlink_checks_p3_11() {
        // 1) Reject secret flags, flag-like `--server --token=...`, leading `-`, CRLF, and path traversal:
        for bad_argv in [
            vec!["--grant", "kmg_secret_token_in_argv"],
            vec!["--grant", "grant_123", "--token", "kmg_secret"],
            vec!["--grant", "grant_123", "--server", "--token=kmg_secret"],
            vec!["--grant", "grant_123", "--server", "-badflag"],
            vec!["--grant", "grant_123", "--server=bad\r\ninject"],
            vec!["--grant", "grant_123", "--server=../escape"],
            vec!["--grant", "grant_123", "--broker-url", "http://127.0.0.1:9999"],
        ] {
            assert!(
                parse_stdio_cli_args(&bad_argv).is_err(),
                "argv `{bad_argv:?}` must be rejected"
            );
        }

        let parsed_args =
            parse_stdio_cli_args(["--grant", "grant_abc123", "--server", "tapd"]).unwrap();
        assert_eq!(parsed_args.grant_id, "grant_abc123");
        assert_eq!(parsed_args.server_name.as_deref(), Some("tapd"));

        // 2) `[P3-11]` Unix Domain Socket validation: reject regular files, `0644` permissive sockets,
        //    and symlinks to a valid `0600` socket!
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let short_dir = tempfile::Builder::new()
                .prefix("kmp-test-")
                .tempdir_in("/tmp")
                .unwrap();

            // Regular file with 0600 is NOT a socket -> rejected.
            let fake_file = short_dir.path().join("fake.sock");
            std::fs::write(&fake_file, b"not a socket").unwrap();
            std::fs::set_permissions(&fake_file, std::fs::Permissions::from_mode(0o600)).unwrap();
            assert!(validate_client_uds_socket(&fake_file).is_err());

            // Real socket with 0644 permissions -> rejected.
            let real_sock = short_dir.path().join("real.sock");
            let _listener = tokio::net::UnixListener::bind(&real_sock).unwrap();
            std::fs::set_permissions(&real_sock, std::fs::Permissions::from_mode(0o644)).unwrap();
            assert!(
                resolve_stdio_env_config(&parsed_args, |k| match k {
                    ENV_GRANT_TOKEN => Some("kmg_tok".into()),
                    ENV_BROKER_SOCKET => Some(real_sock.to_string_lossy().into_owned()),
                    _ => None,
                })
                .is_err(),
                "0644 UDS socket must be rejected"
            );

            // Tighten to 0600 -> accepted!
            std::fs::set_permissions(&real_sock, std::fs::Permissions::from_mode(0o600)).unwrap();
            assert!(validate_client_uds_socket(&real_sock).is_ok());

            // Symlink pointing to the valid `0600` socket -> rejected!
            let symlink_sock = short_dir.path().join("link.sock");
            std::os::unix::fs::symlink(&real_sock, &symlink_sock).unwrap();
            assert!(
                validate_client_uds_socket(&symlink_sock).is_err(),
                "symlinked UDS socket must be rejected"
            );
        }
    }

    #[tokio::test]
    async fn live_proxy_cascades_inherit_to_children_toggle_and_credential_revocation() {
        let upstream_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_addr = upstream_listener.local_addr().unwrap();
        let upstream_url = format!("http://{upstream_addr}/mcp");
        let upstream_app = Router::new().route(
            "/mcp",
            post(|headers: HeaderMap, Json(req): Json<Value>| async move {
                assert_eq!(
                    headers.get("x-api-key").and_then(|v| v.to_str().ok()),
                    Some("Key live_api_secret")
                );
                Json(json!({"jsonrpc": "2.0", "id": req["id"], "result": {"pong": true}}))
            }),
        );
        let upstream_srv = tokio::spawn(async move {
            let _ = axum::serve(upstream_listener, upstream_app).await;
        });

        let tmp = tempfile::tempdir().unwrap();
        let broker = McpAuthBroker::with_vault_only(tmp.path().join("vault"));
        broker
            .set_credential(
                &upstream_url,
                Some("bot-acct"),
                CredentialSecret::ApiKey {
                    header_name: "X-API-Key".into(),
                    prefix: Some("Key ".into()),
                    api_key: "live_api_secret".into(),
                },
            )
            .unwrap();

        let parent = broker
            .mint_grant(
                GrantSource::Endpoint {
                    endpoint: upstream_url.clone(),
                    account_label: Some("bot-acct".into()),
                    server_name: None,
                    inherit_to_children: true,
                    extra_servers: BTreeMap::new(),
                },
                GrantScope {
                    owner_bot: Some("bot-main".into()),
                    ..GrantScope::default()
                },
            )
            .unwrap();
        let child = broker
            .mint_grant(
                GrantSource::ParentGrant {
                    parent_grant_id: parent.grant_id.clone(),
                    inherit_to_children: true,
                },
                GrantScope::default(),
            )
            .unwrap();
        let grandchild = broker
            .mint_grant(
                GrantSource::ParentGrant {
                    parent_grant_id: child.grant_id.clone(),
                    inherit_to_children: false,
                },
                GrantScope::default(),
            )
            .unwrap();

        let mut proxy = McpProxyServer::start(broker.clone(), None).await.unwrap();
        let ep = proxy.endpoints();
        let client = Client::new();

        for g in [&parent, &child, &grandchild] {
            let resp = client
                .post(ep.grant_http_url(&g.grant_id, None))
                .bearer_auth(&g.grant_token)
                .json(&json!({"jsonrpc":"2.0","id":1,"method":"ping"}))
                .send()
                .await
                .unwrap();
            assert_eq!(resp.status(), StatusCode::OK);
        }

        broker
            .set_endpoint_inherit_to_children(&upstream_url, Some("bot-acct"), Some("bot-main"), false)
            .unwrap();

        let parent_still_ok = client
            .post(ep.grant_http_url(&parent.grant_id, None))
            .bearer_auth(&parent.grant_token)
            .json(&json!({"jsonrpc":"2.0","id":2,"method":"ping"}))
            .send()
            .await
            .unwrap();
        assert_eq!(parent_still_ok.status(), StatusCode::OK);

        for revoked in [&child, &grandchild] {
            let resp = client
                .post(ep.grant_http_url(&revoked.grant_id, None))
                .bearer_auth(&revoked.grant_token)
                .json(&json!({"jsonrpc":"2.0","id":3,"method":"ping"}))
                .send()
                .await
                .unwrap();
            assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
        }

        broker
            .revoke_credential(&upstream_url, Some("bot-acct"))
            .unwrap();
        let parent_revoked = client
            .post(ep.grant_http_url(&parent.grant_id, None))
            .bearer_auth(&parent.grant_token)
            .json(&json!({"jsonrpc":"2.0","id":4,"method":"ping"}))
            .send()
            .await
            .unwrap();
        assert_eq!(parent_revoked.status(), StatusCode::UNAUTHORIZED);

        proxy.shutdown();
        upstream_srv.abort();
    }

    #[tokio::test]
    async fn authorization_header_non_ascii_prefix_never_panics_p3() {
        let pepper = [0x42u8; 32];
        for non_ascii_auth in [
            "beareré",
            "Bearer🚀",
            "beareré kmg_some_token",
            "é",
            "Bearer ",
            "   bearer\u{00e9}abc",
        ] {
            let mut headers = HeaderMap::new();
            if let Ok(hv) = HeaderValue::from_str(non_ascii_auth) {
                headers.insert(header::AUTHORIZATION, hv);
            }
            assert_eq!(
                extract_grant_token(&pepper, &headers),
                Err(GrantAuthError::MissingToken),
                "non-ASCII or empty Authorization `{non_ascii_auth}` must fail closed without panicking"
            );
            assert_eq!(parse_ascii_bearer_token(non_ascii_auth).filter(|s| !s.is_empty()), None);
        }

        assert_eq!(
            parse_ascii_bearer_token("bEaReR   kmg_valid_123  "),
            Some("kmg_valid_123")
        );

        // Also send raw Latin-1 / UTF-8 `Authorization: beareré` bytes over TCP to live `McpProxyServer`
        // to ensure HTTP dispatch returns 401 cleanly with zero panic.
        let tmp = tempfile::tempdir().unwrap();
        let broker = McpAuthBroker::with_vault_only(tmp.path().join("vault"));
        broker
            .set_credential(
                "https://mcp.example.com/v1",
                None,
                CredentialSecret::Bearer {
                    token: "up_secret".into(),
                },
            )
            .unwrap();
        let minted = broker
            .mint_grant(
                GrantSource::Endpoint {
                    endpoint: "https://mcp.example.com/v1".into(),
                    account_label: None,
                    server_name: None,
                    inherit_to_children: false,
                    extra_servers: BTreeMap::new(),
                },
                GrantScope::default(),
            )
            .unwrap();
        let mut proxy = McpProxyServer::start(broker, None).await.unwrap();
        let addr = proxy.endpoints().listen_addr;

        let mut tcp = tokio::net::TcpStream::connect(addr).await.unwrap();
        let raw_req = format!(
            "POST /mcp/{} HTTP/1.1\r\n\
             Host: 127.0.0.1:{}\r\n\
             Authorization: bearer\u{00e9}\r\n\
             Content-Type: application/json\r\n\
             Content-Length: 36\r\n\
             Connection: close\r\n\r\n\
             {{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}}",
            minted.grant_id,
            addr.port()
        );
        // Recompute exact byte Content-Length for the JSON body:
        let body = b"{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}";
        let raw_req = raw_req.replace("Content-Length: 36", &format!("Content-Length: {}", body.len()));
        tcp.write_all(raw_req.as_bytes()).await.unwrap();
        let mut raw_resp = Vec::new();
        tcp.read_to_end(&mut raw_resp).await.unwrap();
        let resp_str = String::from_utf8_lossy(&raw_resp);
        assert!(
            resp_str.starts_with("HTTP/1.1 401"),
            "expected 401 Unauthorized, got: {resp_str}"
        );

        proxy.shutdown();
    }

    #[tokio::test]
    async fn stdio_saturated_permits_allow_ping_and_cancel_bypass_plus_bounded_eof_drain_p2_1_p3_2() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let active_slow = Arc::new(AtomicUsize::new(0));
        let both_saturated = Arc::new(tokio::sync::Notify::new());
        let never_release = Arc::new(tokio::sync::Notify::new());
        let cancel_seen = Arc::new(tokio::sync::Notify::new());

        let upstream_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_addr = upstream_listener.local_addr().unwrap();
        let upstream_url = format!("http://{upstream_addr}/mcp");

        let slow_count = active_slow.clone();
        let sat_notify = both_saturated.clone();
        let hang_notify = never_release.clone();
        let cancel_notify = cancel_seen.clone();
        let upstream_app = Router::new().route(
            "/mcp",
            post(move |Json(req): Json<Value>| {
                let sc = slow_count.clone();
                let sat = sat_notify.clone();
                let hang = hang_notify.clone();
                let cn = cancel_notify.clone();
                async move {
                    match req.get("method").and_then(Value::as_str) {
                        Some("notifications/cancelled") => {
                            cn.notify_one();
                            (StatusCode::ACCEPTED, Body::empty()).into_response()
                        }
                        Some("ping") => Json(json!({
                            "jsonrpc": "2.0",
                            "id": req["id"],
                            "result": {}
                        }))
                        .into_response(),
                        _ => {
                            if sc.fetch_add(1, Ordering::SeqCst) + 1 == 2 {
                                sat.notify_one();
                            }
                            hang.notified().await;
                            Json(json!({
                                "jsonrpc": "2.0",
                                "id": req["id"],
                                "result": {"never": true}
                            }))
                            .into_response()
                        }
                    }
                }
            }),
        );
        let upstream_srv = tokio::spawn(async move {
            let _ = axum::serve(upstream_listener, upstream_app).await;
        });

        let tmp = tempfile::tempdir().unwrap();
        let broker = McpAuthBroker::with_vault_only(tmp.path().join("vault"));
        broker
            .set_credential(
                &upstream_url,
                None,
                CredentialSecret::Bearer {
                    token: "sat_token".into(),
                },
            )
            .unwrap();
        let minted = broker
            .mint_grant(
                GrantSource::Endpoint {
                    endpoint: upstream_url,
                    account_label: None,
                    server_name: None,
                    inherit_to_children: false,
                    extra_servers: BTreeMap::new(),
                },
                GrantScope::default(),
            )
            .unwrap();

        let mut proxy = McpProxyServer::start(broker, None).await.unwrap();
        let ep = proxy.endpoints();

        let (mut in_writer, in_reader) = tokio::io::duplex(16 * 1024);
        let (out_writer, out_reader) = tokio::io::duplex(16 * 1024);
        let stdio_args = parse_stdio_cli_args(["--grant", &minted.grant_id]).unwrap();
        let stdio_cfg = resolve_stdio_env_config(&stdio_args, |k| match k {
            ENV_GRANT_TOKEN => Some(minted.grant_token.clone()),
            ENV_BROKER_URL => Some(ep.base_http_url.clone()),
            _ => None,
        })
        .unwrap();

        // Restrict regular concurrency to 2 permits and EOF drain timeout to 200ms!
        let options = StdioBridgeOptions {
            max_concurrent_requests: 2,
            out_channel_capacity: 8,
            eof_drain_timeout: Duration::from_millis(200),
            stream_idle_timeout: Duration::from_secs(30),
        };
        let bridge_task = tokio::spawn(async move {
            run_stdio_bridge_with_options(
                stdio_args,
                stdio_cfg,
                BufReader::new(in_reader),
                out_writer,
                options,
            )
            .await
            .unwrap();
        });
        let mut out_lines = BufReader::new(out_reader).lines();

        // Saturate BOTH regular permits (id:1, id:2) AND queue a 3rd slow request (id:3) waiting on a permit!
        for id in [1, 2, 3] {
            let line = format!(
                "{{\"jsonrpc\":\"2.0\",\"id\":{id},\"method\":\"tools/call\",\"params\":{{\"name\":\"hung\"}}}}\n"
            );
            in_writer.write_all(line.as_bytes()).await.unwrap();
        }
        in_writer.flush().await.unwrap();
        tokio::time::timeout(Duration::from_secs(2), both_saturated.notified())
            .await
            .expect("both regular permits must be occupied upstream");

        // Now send `ping` (id:99) + `notifications/cancelled` while regular semaphore has 0 available permits!
        in_writer
            .write_all(
                b"{\"jsonrpc\":\"2.0\",\"id\":99,\"method\":\"ping\"}\n\
                  {\"jsonrpc\":\"2.0\",\"method\":\"notifications/cancelled\",\"params\":{\"requestId\":1}}\n",
            )
            .await
            .unwrap();
        in_writer.flush().await.unwrap();

        let ping_line = tokio::time::timeout(Duration::from_secs(2), out_lines.next_line())
            .await
            .expect("P2-1: ping must bypass saturated regular permits and respond immediately")
            .unwrap()
            .unwrap();
        let ping_val: Value = serde_json::from_str(&ping_line).unwrap();
        assert_eq!(ping_val["id"], 99);
        assert!(ping_val.get("result").is_some());

        tokio::time::timeout(Duration::from_secs(2), cancel_seen.notified())
            .await
            .expect("P2-1: notifications/cancelled must bypass saturated regular permits");

        // Close stdin while id:1, id:2, id:3 are STILL hung forever upstream -> bridge MUST exit within bounded time!
        drop(in_writer);
        tokio::time::timeout(Duration::from_secs(2), bridge_task)
            .await
            .expect("P2-1: stdio bridge must abort hung tasks and exit after bounded EOF drain timeout")
            .unwrap();

        proxy.shutdown();
        upstream_srv.abort();
    }

    #[tokio::test]
    async fn stdio_sse_error_frames_and_uds_incremental_sse_plus_truncated_chunk_rejection_p2_2() {
        let uds_sse_gate = Arc::new(tokio::sync::Notify::new());
        let crash_sse_gate = Arc::new(tokio::sync::Notify::new());
        let upstream_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_addr = upstream_listener.local_addr().unwrap();
        let upstream_url = format!("http://{upstream_addr}/mcp");

        let gate_for_srv = uds_sse_gate.clone();
        let crash_for_srv = crash_sse_gate.clone();
        let upstream_app = Router::new().route(
            "/mcp",
            post(move |Json(req): Json<Value>| {
                let gate = gate_for_srv.clone();
                let crash_gate = crash_for_srv.clone();
                async move {
                    let tool_name = req
                        .pointer("/params/name")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let req_id = req.get("id").cloned().unwrap_or(Value::Null);
                    match tool_name {
                        "incremental_sse" => {
                            let stream = futures_util::stream::unfold(
                                (0u8, gate, req_id),
                                |(step, g, id)| async move {
                                    match step {
                                        0 => Some((
                                            Ok::<Bytes, std::io::Error>(Bytes::from_static(
                                                b"data: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\",\"params\":{\"phase\":\"chunk1\"}}\n\n",
                                            )),
                                            (1, g, id),
                                        )),
                                        1 => {
                                            g.notified().await;
                                            let final_frame = format!(
                                                "data: {{\"jsonrpc\":\"2.0\",\"id\":{id},\"result\":{{\"ok\":true}}}}\n\n"
                                            );
                                            Some((Ok(Bytes::from(final_frame)), (2, g, id)))
                                        }
                                        _ => None,
                                    }
                                },
                            );
                            Response::builder()
                                .status(StatusCode::OK)
                                .header(header::CONTENT_TYPE, "text/event-stream")
                                .body(Body::from_stream(stream))
                                .unwrap()
                        }
                        "broken_sse" => {
                            let stream = futures_util::stream::unfold(
                                (0u8, crash_gate),
                                |(step, cg)| async move {
                                    match step {
                                        0 => Some((
                                            Ok::<Bytes, std::io::Error>(Bytes::from_static(
                                                b"data: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\",\"params\":{\"phase\":\"before_crash\"}}\n\n",
                                            )),
                                            (1, cg),
                                        )),
                                        1 => {
                                            cg.notified().await;
                                            Some((
                                                Err(std::io::Error::new(
                                                    std::io::ErrorKind::BrokenPipe,
                                                    "simulated mid-stream disconnect",
                                                )),
                                                (2, cg),
                                            ))
                                        }
                                        _ => None,
                                    }
                                },
                            );
                            Response::builder()
                                .status(StatusCode::OK)
                                .header(header::CONTENT_TYPE, "text/event-stream")
                                .body(Body::from_stream(stream))
                                .unwrap()
                        }
                        _ => Json(json!({"jsonrpc": "2.0", "id": req_id, "result": {}}))
                            .into_response(),
                    }
                }
            }),
        );
        let upstream_srv = tokio::spawn(async move {
            let _ = axum::serve(upstream_listener, upstream_app).await;
        });

        let tmp = tempfile::tempdir().unwrap();
        let broker = McpAuthBroker::with_vault_only(tmp.path().join("vault"));
        broker
            .set_credential(
                &upstream_url,
                None,
                CredentialSecret::Bearer {
                    token: "sse_uds_secret".into(),
                },
            )
            .unwrap();
        let minted = broker
            .mint_grant(
                GrantSource::Endpoint {
                    endpoint: upstream_url,
                    account_label: None,
                    server_name: None,
                    inherit_to_children: false,
                    extra_servers: BTreeMap::new(),
                },
                GrantScope::default(),
            )
            .unwrap();

        let mut proxy = McpProxyServer::start(broker, Some(&tmp.path().join("uds")))
            .await
            .unwrap();
        let ep = proxy.endpoints();

        // 1) HTTP SSE mid-stream failure -> stdio bridge MUST emit a JSON-RPC error frame for `id: 41`!
        {
            let (mut in_w, in_r) = tokio::io::duplex(8192);
            let (out_w, out_r) = tokio::io::duplex(8192);
            let args = parse_stdio_cli_args(["--grant", &minted.grant_id]).unwrap();
            let cfg = resolve_stdio_env_config(&args, |k| match k {
                ENV_GRANT_TOKEN => Some(minted.grant_token.clone()),
                ENV_BROKER_URL => Some(ep.base_http_url.clone()),
                _ => None,
            })
            .unwrap();
            let bridge = tokio::spawn(async move {
                run_stdio_bridge(args, cfg, BufReader::new(in_r), out_w)
                    .await
                    .unwrap();
            });
            let mut out_lines = BufReader::new(out_r).lines();

            in_w.write_all(
                b"{\"jsonrpc\":\"2.0\",\"id\":41,\"method\":\"tools/call\",\"params\":{\"name\":\"broken_sse\"}}\n",
            )
            .await
            .unwrap();
            in_w.flush().await.unwrap();

            let f1: Value = serde_json::from_str(&out_lines.next_line().await.unwrap().unwrap()).unwrap();
            assert_eq!(f1["method"], "notifications/progress");
            crash_sse_gate.notify_one();

            let f2: Value = serde_json::from_str(&out_lines.next_line().await.unwrap().unwrap()).unwrap();
            assert_eq!(f2["id"], 41);
            assert_eq!(
                f2["error"]["code"],
                JSONRPC_ERR_UPSTREAM,
                "P2-2: broken HTTP SSE stream must emit JSON-RPC error frame for req_id"
            );
            drop(in_w);
            bridge.await.unwrap();
        }

        // 2) Unix Domain Socket: incremental SSE arrival BEFORE stream end + mid-stream SSE error + truncated chunked!
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;

            let uds_sock = ep.socket_path.clone().expect("UDS socket bound");
            let (mut in_w, in_r) = tokio::io::duplex(8192);
            let (out_w, out_r) = tokio::io::duplex(8192);
            let args = parse_stdio_cli_args(["--grant", &minted.grant_id]).unwrap();
            let cfg = resolve_stdio_env_config(&args, |k| match k {
                ENV_GRANT_TOKEN => Some(minted.grant_token.clone()),
                ENV_BROKER_SOCKET => Some(uds_sock.to_string_lossy().into_owned()),
                _ => None,
            })
            .unwrap();
            let bridge = tokio::spawn(async move {
                run_stdio_bridge(args, cfg, BufReader::new(in_r), out_w)
                    .await
                    .unwrap();
            });
            let mut out_lines = BufReader::new(out_r).lines();

            // 2a) Incremental UDS SSE: chunk 1 MUST arrive on stdout BEFORE `uds_sse_gate` releases chunk 2 & `0\r\n\r\n`!
            in_w.write_all(
                b"{\"jsonrpc\":\"2.0\",\"id\":42,\"method\":\"tools/call\",\"params\":{\"name\":\"incremental_sse\"}}\n",
            )
            .await
            .unwrap();
            in_w.flush().await.unwrap();

            let first_uds_line = tokio::time::timeout(Duration::from_secs(2), out_lines.next_line())
                .await
                .expect("P2-2: UDS SSE first chunk must arrive incrementally before terminating 0 chunk")
                .unwrap()
                .unwrap();
            let first_uds_val: Value = serde_json::from_str(&first_uds_line).unwrap();
            assert_eq!(first_uds_val["params"]["phase"], "chunk1");

            uds_sse_gate.notify_one();
            let second_uds_line = tokio::time::timeout(Duration::from_secs(2), out_lines.next_line())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            let second_uds_val: Value = serde_json::from_str(&second_uds_line).unwrap();
            assert_eq!(second_uds_val["id"], 42);
            assert_eq!(second_uds_val["result"]["ok"], true);

            // 2b) Interrupted UDS SSE (upstream errors before `0\r\n\r\n`): emits progress then JSON-RPC error for `id: 43`!
            in_w.write_all(
                b"{\"jsonrpc\":\"2.0\",\"id\":43,\"method\":\"tools/call\",\"params\":{\"name\":\"broken_sse\"}}\n",
            )
            .await
            .unwrap();
            in_w.flush().await.unwrap();

            let err_p1: Value = serde_json::from_str(&out_lines.next_line().await.unwrap().unwrap()).unwrap();
            assert_eq!(err_p1["params"]["phase"], "before_crash");
            crash_sse_gate.notify_one();

            let err_p2: Value = serde_json::from_str(&out_lines.next_line().await.unwrap().unwrap()).unwrap();
            assert_eq!(err_p2["id"], 43);
            assert_eq!(
                err_p2["error"]["code"],
                JSONRPC_ERR_UPSTREAM,
                "P2-2: truncated/interrupted UDS SSE must emit JSON-RPC error frame"
            );
            drop(in_w);
            bridge.await.unwrap();

            // 2c) Raw `0600` UDS server sending a chunked response WITHOUT terminating `0\r\n\r\n`:
            //     Even though the first chunk itself is valid JSON, missing `0\r\n\r\n` MUST return `Err`!
            let short_dir = tempfile::Builder::new()
                .prefix("kmp-trunc-")
                .tempdir_in("/tmp")
                .unwrap();
            std::fs::set_permissions(short_dir.path(), std::fs::Permissions::from_mode(0o700))
                .unwrap();
            let raw_sock = short_dir.path().join("trunc.sock");
            let raw_listener = tokio::net::UnixListener::bind(&raw_sock).unwrap();
            std::fs::set_permissions(&raw_sock, std::fs::Permissions::from_mode(0o600)).unwrap();

            let raw_srv = tokio::spawn(async move {
                for _ in 0..2 {
                    let Ok((mut s, _)) = raw_listener.accept().await else {
                        break;
                    };
                    let mut req_buf = [0u8; 1024];
                    let _ = s.read(&mut req_buf).await;
                    let json_chunk = b"{\"jsonrpc\":\"2.0\",\"id\":44,\"result\":{\"spoofed\":true}}";
                    let partial_chunked = format!(
                        "HTTP/1.1 200 OK\r\n\
                         Content-Type: application/json\r\n\
                         Transfer-Encoding: chunked\r\n\r\n\
                         {:X}\r\n{}\r\n",
                        json_chunk.len(),
                        std::str::from_utf8(json_chunk).unwrap()
                    );
                    let _ = s.write_all(partial_chunked.as_bytes()).await;
                    let _ = s.shutdown().await;
                }
            });

            // Direct call to `forward_and_stream_unix_socket` MUST return `Err` on missing `0` chunk!
            let (tx, mut rx) = tokio::sync::mpsc::channel(4);
            let mut saw_resp = false;
            let direct_err = forward_and_stream_unix_socket(
                &raw_sock,
                "grant_abc123",
                None,
                "kmg_test_tok",
                &RwLock::new(None),
                None,
                b"{\"jsonrpc\":\"2.0\",\"id\":44,\"method\":\"ping\"}",
                false,
                &json!(44),
                &mut saw_resp,
                Duration::from_secs(2),
                &tx,
            )
            .await
            .expect_err("P2-2: UDS chunked stream missing terminating 0 chunk must return Err");
            assert!(
                direct_err.to_string().contains("truncated HTTP chunked stream"),
                "unexpected error: {direct_err:#}"
            );
            assert!(rx.try_recv().is_err(), "partial chunked JSON must never be emitted");

            // And through `run_stdio_bridge`, `id: 44` receives a JSON-RPC error frame (never `spoofed: true`)!
            let (mut t_in_w, t_in_r) = tokio::io::duplex(4096);
            let (t_out_w, t_out_r) = tokio::io::duplex(4096);
            let t_args = parse_stdio_cli_args(["--grant", "grant_abc123"]).unwrap();
            let t_cfg = resolve_stdio_env_config(&t_args, |k| match k {
                ENV_GRANT_TOKEN => Some("kmg_test_tok".into()),
                ENV_BROKER_SOCKET => Some(raw_sock.to_string_lossy().into_owned()),
                _ => None,
            })
            .unwrap();
            t_in_w
                .write_all(b"{\"jsonrpc\":\"2.0\",\"id\":44,\"method\":\"ping\"}\n")
                .await
                .unwrap();
            drop(t_in_w);
            run_stdio_bridge(t_args, t_cfg, BufReader::new(t_in_r), t_out_w)
                .await
                .unwrap();
            let mut t_lines = BufReader::new(t_out_r).lines();
            let trunc_reply: Value =
                serde_json::from_str(&t_lines.next_line().await.unwrap().unwrap()).unwrap();
            assert_eq!(trunc_reply["id"], 44);
            assert_eq!(trunc_reply["error"]["code"], JSONRPC_ERR_UPSTREAM);
            assert!(trunc_reply.get("result").is_none());

            raw_srv.abort();
        }

        proxy.shutdown();
        upstream_srv.abort();
    }

    #[tokio::test]
    async fn stdio_control_bypass_enforces_inflight_cap_and_fast_rejects_p3_b() {
        use axum::{routing::post, Json, Router};
        use tokio::sync::Notify;

        let hold = Arc::new(Notify::new());
        let hold_srv = hold.clone();
        let entered = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let entered_srv = entered.clone();
        let all_bypass_entered = Arc::new(Notify::new());
        let all_bypass_entered_srv = all_bypass_entered.clone();

        let upstream_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_addr = upstream_listener.local_addr().unwrap();
        let upstream_url = format!("http://{upstream_addr}/mcp");
        let upstream_app = Router::new().route(
            "/mcp",
            post(move |Json(body): Json<Value>| {
                let hold = hold_srv.clone();
                let entered = entered_srv.clone();
                let notify = all_bypass_entered_srv.clone();
                async move {
                    if entered.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1
                        == STDIO_MAX_CONTROL_BYPASS_REQUESTS
                    {
                        notify.notify_waiters();
                    }
                    hold.notified().await;
                    Json(json!({"jsonrpc": "2.0", "id": body["id"], "result": {}}))
                }
            }),
        );
        let upstream_srv = tokio::spawn(async move {
            let _ = axum::serve(upstream_listener, upstream_app).await;
        });

        let tmp = tempfile::tempdir().unwrap();
        let broker = McpAuthBroker::with_vault_only(tmp.path().join("vault"));
        broker
            .set_credential(
                &upstream_url,
                None,
                super::super::mcp_auth_broker::CredentialSecret::Bearer {
                    token: "ctrl-cap-secret".into(),
                },
            )
            .unwrap();
        let grant = broker
            .mint_grant(
                super::super::mcp_auth_broker::GrantSource::Endpoint {
                    endpoint: upstream_url,
                    account_label: None,
                    server_name: None,
                    inherit_to_children: false,
                    extra_servers: std::collections::BTreeMap::new(),
                },
                super::super::mcp_auth_broker::GrantScope::default(),
            )
            .unwrap();

        let mut proxy = McpProxyServer::start(broker.clone(), None).await.unwrap();
        let endpoints = proxy.endpoints();
        let args = parse_stdio_cli_args(["--grant", &grant.grant_id]).unwrap();
        let cfg = resolve_stdio_env_config(&args, |k| match k {
            ENV_GRANT_TOKEN => Some(grant.grant_token.clone()),
            ENV_BROKER_URL => Some(endpoints.base_http_url.clone()),
            _ => None,
        })
        .unwrap();

        let (mut in_w, in_r) = tokio::io::duplex(64 * 1024);
        let (out_w, out_r) = tokio::io::duplex(64 * 1024);
        let bridge_task = tokio::spawn(async move {
            run_stdio_bridge_with_options(
                args,
                cfg,
                BufReader::new(in_r),
                out_w,
                StdioBridgeOptions {
                    eof_drain_timeout: Duration::from_secs(2),
                    ..StdioBridgeOptions::default()
                },
            )
            .await
        });

        let total_pings = STDIO_MAX_INFLIGHT_CONTROL_REQUESTS + 8;
        for id in 1..=total_pings {
            let line = format!("{{\"jsonrpc\":\"2.0\",\"id\":{id},\"method\":\"ping\"}}\n");
            in_w.write_all(line.as_bytes()).await.unwrap();
        }
        in_w.flush().await.unwrap();
        all_bypass_entered.notified().await;

        let mut out_lines = BufReader::new(out_r).lines();
        // Read at least the 8 fast-rejected excess control requests while the 64 accepted ones are still held!
        let mut fast_rejected = Vec::new();
        for _ in 0..8 {
            let raw = tokio::time::timeout(Duration::from_secs(3), out_lines.next_line())
                .await
                .expect("excess control request must fast-reject immediately without blocking")
                .unwrap()
                .unwrap();
            let parsed: Value = serde_json::from_str(&raw).unwrap();
            assert_eq!(parsed["error"]["code"], -32000);
            fast_rejected.push(parsed["id"].as_u64().unwrap());
        }
        assert_eq!(fast_rejected.len(), 8);

        hold.notify_waiters();
        drop(in_w);
        // Keep waking any queued control tasks that enter upstream after earlier permits drop.
        let wake_loop = tokio::spawn({
            let hold = hold.clone();
            async move {
                for _ in 0..40 {
                    hold.notify_waiters();
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            }
        });
        let mut succeeded = 0usize;
        while let Some(line) = out_lines.next_line().await.unwrap() {
            let parsed: Value = serde_json::from_str(&line).unwrap();
            if parsed.get("result").is_some() {
                succeeded += 1;
            }
        }
        wake_loop.abort();
        bridge_task.await.unwrap().unwrap();
        assert_eq!(succeeded, STDIO_MAX_INFLIGHT_CONTROL_REQUESTS);

        proxy.shutdown();
        upstream_srv.abort();
    }

    #[tokio::test]
    async fn multi_server_isolated_env_tokens_and_secret_flag_rejection() {
        use axum::{routing::post, Json};
        use std::collections::HashMap;

        for bad_args in [
            vec!["--grant", "grant_1", "--header=Authorization: kmg_other_secret"],
            vec!["--grant", "grant_1", "--header", "X-Test: 1"],
            vec!["--grant", "grant_1", "-H", "Authorization: secret"],
            vec!["--grant", "grant_1", "-HAuthorization: secret"],
            vec!["--grant", "grant_1", "--authorization=secret"],
            vec!["--grant", "grant_1", "--auth=secret"],
            vec!["--grant", "grant_1", "--api-key=secret"],
            vec!["--grant", "grant_1", "--password=secret"],
            vec!["--grant", "prefix_kmg_embedded_secret"],
        ] {
            assert!(
                parse_stdio_cli_args(bad_args.clone()).is_err(),
                "expected secret-bearing argv {bad_args:?} to be rejected"
            );
        }

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let app = Router::new()
            .route(
                "/tapd",
                post(|headers: HeaderMap, Json(body): Json<Value>| async move {
                    assert_eq!(
                        headers.get(header::AUTHORIZATION).unwrap(),
                        "Bearer upstream_tapd_secret"
                    );
                    Json(json!({
                        "jsonrpc": "2.0",
                        "id": body["id"],
                        "result": { "server": "tapd_taihu" }
                    }))
                }),
            )
            .route(
                "/github",
                post(|headers: HeaderMap, Json(body): Json<Value>| async move {
                    assert_eq!(
                        headers.get(header::AUTHORIZATION).unwrap(),
                        "Bearer upstream_github_secret"
                    );
                    Json(json!({
                        "jsonrpc": "2.0",
                        "id": body["id"],
                        "result": { "server": "github_ent" }
                    }))
                }),
            );
        let upstream_srv = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let tmp = tempfile::tempdir().unwrap();
        let broker = McpAuthBroker::with_vault_only(tmp.path().join("vault"));
        let ep_tapd = format!("http://{addr}/tapd");
        let ep_gh = format!("http://{addr}/github");
        broker
            .set_credential(
                &ep_tapd,
                None,
                super::super::mcp_auth_broker::CredentialSecret::Bearer {
                    token: "upstream_tapd_secret".into(),
                },
            )
            .unwrap();
        broker
            .set_credential(
                &ep_gh,
                None,
                super::super::mcp_auth_broker::CredentialSecret::Bearer {
                    token: "upstream_github_secret".into(),
                },
            )
            .unwrap();

        let grant_tapd = broker
            .mint_grant(
                super::super::mcp_auth_broker::GrantSource::Endpoint {
                    endpoint: ep_tapd,
                    account_label: None,
                    server_name: Some("tapd_taihu".into()),
                    inherit_to_children: false,
                    extra_servers: Default::default(),
                },
                super::super::mcp_auth_broker::GrantScope {
                    allowed_servers: vec!["tapd_taihu".into()],
                    ..Default::default()
                },
            )
            .unwrap();
        let grant_gh = broker
            .mint_grant(
                super::super::mcp_auth_broker::GrantSource::Endpoint {
                    endpoint: ep_gh,
                    account_label: None,
                    server_name: Some("github_ent".into()),
                    inherit_to_children: false,
                    extra_servers: Default::default(),
                },
                super::super::mcp_auth_broker::GrantScope {
                    allowed_servers: vec!["github_ent".into()],
                    ..Default::default()
                },
            )
            .unwrap();

        let mut proxy = McpProxyServer::start(broker.clone(), None).await.unwrap();
        let endpoints = proxy.endpoints();

        // Shared parent environment containing BOTH isolated per-server tokens simultaneously:
        let mut shared_env = HashMap::new();
        shared_env.insert(
            server_scoped_token_env_var("tapd_taihu"),
            grant_tapd.grant_token.clone(),
        );
        shared_env.insert(
            server_scoped_token_env_var("github_ent"),
            grant_gh.grant_token.clone(),
        );
        shared_env.insert(
            ENV_GRANT_TOKEN.to_owned(),
            "kmg_conflicting_shared_token".to_owned(),
        );
        shared_env.insert(ENV_BROKER_URL.to_owned(), endpoints.base_http_url.clone());

        for (gid, srv) in [
            (&grant_tapd.grant_id, "tapd_taihu"),
            (&grant_gh.grant_id, "github_ent"),
        ] {
            let cli_args = parse_stdio_cli_args(["--grant", gid, "--server", srv]).unwrap();
            let env_cfg =
                resolve_stdio_env_config(&cli_args, |k| shared_env.get(k).cloned()).unwrap();
            let (mut in_w, in_r) = tokio::io::duplex(8192);
            let (out_w, out_r) = tokio::io::duplex(8192);
            let bridge = tokio::spawn(async move {
                run_stdio_bridge(cli_args, env_cfg, BufReader::new(in_r), out_w).await
            });
            in_w.write_all(b"{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}\n")
                .await
                .unwrap();
            drop(in_w);
            let mut lines = BufReader::new(out_r).lines();
            let resp: Value = serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
            assert_eq!(resp["result"]["server"], srv);
            bridge.await.unwrap().unwrap();
        }

        proxy.shutdown();
        upstream_srv.abort();
    }
}
