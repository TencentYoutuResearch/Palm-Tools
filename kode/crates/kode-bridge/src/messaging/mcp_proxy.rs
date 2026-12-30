//! Local MCP Proxy (Loopback `127.0.0.1:0` HTTP + `0600` Unix Domain Socket + Stdio Bridge).
//!
//! Security properties:
//! - Loopback listener binds exclusively to `127.0.0.1:0` (rejecting non-loopback / wildcard IPs)
//!   and optional private `0600` UDS inside a `0700` directory.
//! - Strict `Host` header validation prevents DNS rebinding; browser `Origin` headers are rejected.
//! - `X-Kode-Grant-Token` / `Authorization: Bearer <grant_token>` is verified in constant time
//!   against active grants in `McpAuthBroker`; revoked or expired grants immediately fail with `401`
//!   and a JSON-RPC auth error payload.
//! - Upstream OAuth tokens or Protected Headers are injected dynamically (with singleflight refresh
//!   and single retry on upstream `401`) without ever writing real secrets to CLI configs or `argv`.

use std::{
    net::{IpAddr, Ipv4Addr, SocketAddr},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use anyhow::{bail, ensure, Context, Result};
use axum::{
    body::Bytes,
    extract::{Path as AxumPath, State},
    http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::any,
    Router,
};
use reqwest::{Client, Url};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::{
    io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader},
    sync::watch,
};

use super::mcp_auth_broker::{GrantAuthError, McpAuthBroker};

pub const ENV_GRANT_TOKEN: &str = "KODE_MCP_GRANT_TOKEN";
pub const ENV_BROKER_URL: &str = "KODE_MCP_BROKER_URL";
pub const ENV_BROKER_SOCKET: &str = "KODE_MCP_BROKER_SOCKET";

pub const HEADER_GRANT_TOKEN: &str = "x-kode-grant-token";
pub const HEADER_GRANT_ID: &str = "x-kode-grant-id";

const MAX_PROXY_BODY_BYTES: usize = 16 * 1024 * 1024;
const JSONRPC_ERR_UNAUTHORIZED: i32 = -32001;
const JSONRPC_ERR_READ_ONLY: i32 = -32003;
const JSONRPC_ERR_UPSTREAM: i32 = -32002;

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
        match server_name.map(str::trim).filter(|s| !s.is_empty()) {
            Some(srv) => format!("{}/mcp/{grant_id}/{srv}", self.base_http_url),
            None => format!("{}/mcp/{grant_id}", self.base_http_url),
        }
    }
}

/// Secret-free MCP server configuration exported for Phase 2 integration
/// (ACP `session/new`, Codex `config.toml`, Claude/Cursor/CodeBuddy/Antigravity JSON).
/// By type construction, this structure never accepts or contains any upstream token,
/// API key, client secret, or raw `grant_token`.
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
    /// ACP `session/new` / `session/load` `mcpServers` entry (`env` values remain empty;
    /// ephemeral env vars are injected on the spawned ACP host/child process).
    pub fn to_acp_entry(&self) -> Value {
        json!({
            "name": self.name,
            "command": self.command,
            "args": self.args,
            "env": [],
        })
    }

    /// Standard CLI JSON `mcpServers.<name>` stdio entry (Claude, CodeBuddy, Cursor, Antigravity).
    /// When `isolated_env_placeholders` is `true`, emits `${env:VAR}` variable references rather
    /// than secret values.
    pub fn to_cli_mcp_json(&self, isolated_env_placeholders: bool) -> Value {
        let mut env = serde_json::Map::new();
        if isolated_env_placeholders {
            for var in &self.env_vars {
                env.insert(var.clone(), json!(format!("${{env:{var}}}")));
            }
        }
        json!({
            "type": "stdio",
            "command": self.command,
            "args": self.args,
            "env": Value::Object(env),
        })
    }

    /// Loopback HTTP `mcpServers.<name>` entry referencing `${env:KODE_MCP_GRANT_TOKEN}`.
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

    /// Codex `config.toml` `[mcp_servers.<name>]` table using `env_vars` pass-through
    /// so zero credentials are persisted to `config.toml`.
    pub fn to_codex_toml_table(&self) -> toml_edit::Table {
        use toml_edit::{value, Array, Table};
        let mut table = Table::new();
        table["command"] = value(self.command.as_str());
        table["args"] = value(self.args.iter().map(String::as_str).collect::<Array>());
        table["env_vars"] = value(self.env_vars.iter().map(String::as_str).collect::<Array>());
        table
    }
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
        .or_else(|| std::env::current_exe().ok())
        .unwrap_or_else(|| PathBuf::from("kode"))
        .to_string_lossy()
        .into_owned();

    let mut args = vec![
        "--mcp-proxy".to_owned(),
        "--grant".to_owned(),
        grant_id.trim().to_owned(),
    ];
    let clean_target = target_server
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    if let Some(ref srv) = clean_target {
        args.push("--server".to_owned());
        args.push(srv.clone());
    }

    let env_vars = vec![
        ENV_GRANT_TOKEN.to_owned(),
        ENV_BROKER_URL.to_owned(),
        ENV_BROKER_SOCKET.to_owned(),
    ];

    let http_url = endpoints.map(|ep| ep.grant_http_url(grant_id.trim(), clean_target.as_deref()));
    let socket_path = endpoints.and_then(|ep| ep.socket_path.clone());

    ProxyDefinition {
        name: server_name.trim().to_owned(),
        grant_id: grant_id.trim().to_owned(),
        target_server: clean_target,
        command,
        args,
        env_vars,
        http_url,
        socket_path,
        bearer_token_env_var: ENV_GRANT_TOKEN.to_owned(),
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
        Self::start_on_addr(
            broker,
            SocketAddr::from(([127, 0, 0, 1], 0)),
            preferred_socket_dir,
        )
        .await
    }

    pub async fn start_on_addr(
        broker: Arc<McpAuthBroker>,
        bind_addr: SocketAddr,
        preferred_socket_dir: Option<&Path>,
    ) -> Result<McpProxyHandle> {
        validate_loopback_bind(bind_addr)?;
        let tcp_listener = tokio::net::TcpListener::bind(bind_addr)
            .await
            .context("failed to bind loopback MCP HTTP proxy")?;
        let actual_addr = tcp_listener.local_addr()?;
        validate_loopback_bind(actual_addr)?;

        let upstream_http = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(120))
            .build()?;

        let core = Arc::new(ProxyCore {
            broker,
            upstream_http,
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
            .layer(axum::extract::DefaultBodyLimit::max(MAX_PROXY_BODY_BYTES))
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
        // macOS `sockaddr_un.sun_path` max length is 104 bytes including NUL.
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

struct RawHttpReply {
    status: StatusCode,
    headers: Vec<(HeaderName, HeaderValue)>,
    body: Vec<u8>,
}

impl RawHttpReply {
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
        Self {
            status,
            headers,
            body,
        }
    }

    fn into_axum_response(self) -> Response {
        let mut resp = (self.status, self.body).into_response();
        let map = resp.headers_mut();
        for (k, v) in self.headers {
            map.insert(k, v);
        }
        resp
    }
}

fn extract_jsonrpc_id(parsed: Option<&Value>) -> Value {
    match parsed {
        Some(Value::Object(map)) => map.get("id").cloned().unwrap_or(Value::Null),
        _ => Value::Null,
    }
}

fn validate_host_and_origin(transport: TransportKind, headers: &HeaderMap) -> std::result::Result<(), &'static str> {
    // Reject browser-initiated cross-origin requests immediately.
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
        .and_then(|v| {
            let trimmed = v.trim();
            if trimmed.len() > 7 && trimmed[..7].eq_ignore_ascii_case("bearer ") {
                Some(trimmed[7..].trim())
            } else {
                None
            }
        })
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

impl ProxyCore {
    async fn dispatch(
        &self,
        transport: TransportKind,
        method: Method,
        path_grant_id: Option<&str>,
        server_name: Option<&str>,
        headers: &HeaderMap,
        body: &[u8],
    ) -> RawHttpReply {
        let parsed_json: Option<Value> = if body.is_empty() {
            None
        } else {
            serde_json::from_slice(body).ok()
        };
        let req_id = extract_jsonrpc_id(parsed_json.as_ref());

        // 1. Strict Host & Origin check (anti-DNS-rebinding).
        if let Err(reason) = validate_host_and_origin(transport, headers) {
            return RawHttpReply::json_error(
                StatusCode::FORBIDDEN,
                req_id,
                JSONRPC_ERR_UNAUTHORIZED,
                reason,
            );
        }

        // 2. Method allowlist for Streamable HTTP MCP.
        if !matches!(method, Method::POST | Method::GET | Method::DELETE) {
            return RawHttpReply::json_error(
                StatusCode::METHOD_NOT_ALLOWED,
                req_id,
                -32600,
                "unsupported HTTP method for MCP proxy",
            );
        }

        // 3. Extract & constant-time verify grant token + grant_id consistency.
        let header_grant_id = headers
            .get(HEADER_GRANT_ID)
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty());

        if let (Some(p_id), Some(h_id)) = (path_grant_id, header_grant_id) {
            if p_id != h_id {
                return RawHttpReply::json_error(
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
                return RawHttpReply::json_error(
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
                return RawHttpReply::json_error(
                    StatusCode::UNAUTHORIZED,
                    req_id,
                    JSONRPC_ERR_UNAUTHORIZED,
                    err.public_message(),
                );
            }
        };

        // 4. Resolve allowed server binding for this grant.
        let binding = match grant.resolve_binding(server_name) {
            Ok(b) => b,
            Err(_) => {
                return RawHttpReply::json_error(
                    StatusCode::FORBIDDEN,
                    req_id,
                    JSONRPC_ERR_UNAUTHORIZED,
                    "target MCP server is not permitted by this grant",
                );
            }
        };

        // 5. Enforce fail-closed `read_only` policy before touching upstream.
        if method == Method::POST {
            let Some(ref payload) = parsed_json else {
                return RawHttpReply::json_error(
                    StatusCode::BAD_REQUEST,
                    Value::Null,
                    -32700,
                    "MCP POST body must be valid JSON-RPC",
                );
            };
            if let Err(violation) =
                self.broker
                    .enforce_jsonrpc_policy(&grant, server_name, payload)
            {
                return RawHttpReply::json_error(
                    StatusCode::FORBIDDEN,
                    req_id,
                    JSONRPC_ERR_READ_ONLY,
                    &violation.message,
                );
            }
        } else if grant.scope.read_only && method == Method::DELETE {
            // Session close DELETE is safe, allow it.
        }

        // 6. Dynamically resolve & inject upstream OAuth token / Protected Headers.
        let mut injection = match self.broker.resolve_upstream_auth(&binding, false).await {
            Ok(inj) => inj,
            Err(_) => {
                return RawHttpReply::json_error(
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
                return RawHttpReply::json_error(
                    StatusCode::BAD_GATEWAY,
                    req_id,
                    JSONRPC_ERR_UPSTREAM,
                    "failed to reach upstream MCP server",
                );
            }
        };

        // Single retry with forced OAuth refresh if upstream rejected our cached token with 401.
        if upstream_resp.status() == StatusCode::UNAUTHORIZED && injection.is_oauth {
            if let Ok(refreshed_inj) = self.broker.resolve_upstream_auth(&binding, true).await {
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

        let resp_bytes = match upstream_resp.bytes().await {
            Ok(b) => b.to_vec(),
            Err(_) => {
                return RawHttpReply::json_error(
                    StatusCode::BAD_GATEWAY,
                    req_id,
                    JSONRPC_ERR_UPSTREAM,
                    "upstream MCP response stream interrupted",
                );
            }
        };

        if is_tools_list && status.is_success() {
            learn_tools_metadata_from_response(
                &self.broker,
                &grant.grant_id,
                server_name,
                &resp_bytes,
            );
        }

        // Never leak raw upstream 401/403 WWW-Authenticate challenges or body details that might echo tokens.
        if status == StatusCode::UNAUTHORIZED {
            return RawHttpReply::json_error(
                StatusCode::BAD_GATEWAY,
                req_id,
                JSONRPC_ERR_UPSTREAM,
                "upstream MCP server rejected stored credentials",
            );
        }

        RawHttpReply {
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

        // Forward strictly safe MCP protocol headers only.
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

        // Inject real upstream credentials / Protected Headers (overwriting any colliding names).
        for (hn, hv) in &injection.headers {
            req = req.header(hn, hv);
        }

        if !body.is_empty() {
            req = req.body(body.to_vec());
        }
        req.send().await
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
    // Streamable HTTP SSE format (`data: {...}`).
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
            content_length <= MAX_PROXY_BODY_BYTES,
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
                let reply = RawHttpReply::json_error(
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
    reply: RawHttpReply,
    close: bool,
) -> Result<()> {
    let reason = reply.status.canonical_reason().unwrap_or("OK");
    let mut head = format!(
        "HTTP/1.1 {} {}\r\nContent-Length: {}\r\nConnection: {}\r\n",
        reply.status.as_u16(),
        reason,
        reply.body.len(),
        if close { "close" } else { "keep-alive" }
    );
    for (hn, hv) in &reply.headers {
        if let Ok(val_str) = hv.to_str() {
            head.push_str(&format!("{}: {}\r\n", hn.as_str(), val_str));
        }
    }
    head.push_str("\r\n");
    writer.write_all(head.as_bytes()).await?;
    if !reply.body.is_empty() {
        writer.write_all(&reply.body).await?;
    }
    writer.flush().await?;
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
    let trimmed = grant_id.trim();
    ensure!(
        !trimmed.is_empty() && trimmed.len() <= 128,
        "--grant requires a valid non-empty grant_id"
    );
    ensure!(
        !trimmed.starts_with("kmg_"),
        "refusing grant_token in --grant argv; pass KODE_MCP_GRANT_TOKEN via environment variable only"
    );
    ensure!(
        trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-')),
        "invalid characters in --grant identifier"
    );
    Ok(trimmed.to_owned())
}

/// Parses CLI arguments for `kode --mcp-proxy --grant <grant_id> [--server <name>]`.
/// Rejects any attempt to pass tokens, secrets, or broker URLs via `argv`.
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
        if matches!(
            arg,
            "--token"
                | "--grant-token"
                | "--secret"
                | "--url"
                | "--broker-url"
                | "--socket"
                | "--broker-socket"
        ) || arg.starts_with("--token=")
            || arg.starts_with("--grant-token=")
            || arg.starts_with("--secret=")
            || arg.starts_with("--url=")
            || arg.starts_with("--broker-url=")
            || arg.starts_with("--socket=")
            || arg.starts_with("--broker-socket=")
        {
            bail!(
                "secrets and broker endpoints are forbidden in argv; use KODE_MCP_GRANT_TOKEN and KODE_MCP_BROKER_URL/KODE_MCP_BROKER_SOCKET environment variables"
            );
        }

        if arg == "--grant" {
            i += 1;
            let val = items
                .get(i)
                .context("--grant requires a <grant_id> value")?;
            grant_id = Some(validate_grant_id_arg(val)?);
        } else if let Some(val) = arg.strip_prefix("--grant=") {
            grant_id = Some(validate_grant_id_arg(val)?);
        } else if arg == "--server" {
            i += 1;
            let val = items
                .get(i)
                .context("--server requires a <server_name> value")?
                .trim()
                .to_owned();
            ensure!(!val.is_empty(), "--server cannot be empty");
            server_name = Some(val);
        } else if let Some(val) = arg.strip_prefix("--server=") {
            let val = val.trim().to_owned();
            ensure!(!val.is_empty(), "--server cannot be empty");
            server_name = Some(val);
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

pub fn validate_loopback_broker_url(
    raw: &str,
    grant_id: &str,
    server_name: Option<&str>,
) -> Result<Url> {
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
        let full_path = match server_name.map(str::trim).filter(|s| !s.is_empty()) {
            Some(srv) => format!("/mcp/{grant_id}/{srv}"),
            None => format!("/mcp/{grant_id}"),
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

/// Reads `KODE_MCP_GRANT_TOKEN` and `KODE_MCP_BROKER_SOCKET` / `KODE_MCP_BROKER_URL`
/// exclusively from an environment lookup closure.
pub fn resolve_stdio_env_config<F>(
    args: &StdioProxyArgs,
    get_env: F,
) -> Result<StdioEnvConfig>
where
    F: Fn(&str) -> Option<String>,
{
    let grant_token = get_env(ENV_GRANT_TOKEN)
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .with_context(|| format!("missing required {ENV_GRANT_TOKEN} environment variable"))?;
    ensure!(
        !grant_token.contains('\r') && !grant_token.contains('\n'),
        "invalid control characters in KODE_MCP_GRANT_TOKEN"
    );

    if let Some(sock) = get_env(ENV_BROKER_SOCKET)
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
    {
        return Ok(StdioEnvConfig {
            grant_token,
            target: StdioBrokerTarget::UnixSocket(PathBuf::from(sock)),
        });
    }

    if let Some(raw_url) = get_env(ENV_BROKER_URL)
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
    {
        let url =
            validate_loopback_broker_url(&raw_url, &args.grant_id, args.server_name.as_deref())?;
        return Ok(StdioEnvConfig {
            grant_token,
            target: StdioBrokerTarget::HttpLoopback(url),
        });
    }

    bail!("either {ENV_BROKER_SOCKET} or {ENV_BROKER_URL} must be set in environment")
}

/// Entry point invoked by `kode --mcp-proxy --grant <grant_id>` and `kode mcp-proxy --grant <grant_id>`.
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
    // Scrub grant token from process environment once captured in memory.
    std::env::remove_var(ENV_GRANT_TOKEN);

    let stdin = BufReader::new(tokio::io::stdin());
    let stdout = tokio::io::stdout();
    run_stdio_bridge(args, env_cfg, stdin, stdout).await
}

pub async fn run_stdio_bridge<R, W>(
    args: StdioProxyArgs,
    config: StdioEnvConfig,
    input: R,
    mut output: W,
) -> Result<()>
where
    R: AsyncBufRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let http_client = Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(120))
        .build()?;

    let mut session_id: Option<String> = None;
    let mut lines = input.lines();

    while let Some(line) = lines.next_line().await? {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let parsed: Value = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(_) => {
                let err_line = json!({
                    "jsonrpc": "2.0",
                    "id": Value::Null,
                    "error": {"code": -32700, "message": "Parse error"}
                });
                write_jsonrpc_line(&mut output, &err_line).await?;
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
        let req_id = extract_jsonrpc_id(Some(&parsed));

        let forward_res = forward_stdio_message(
            &http_client,
            &args,
            &config,
            session_id.as_deref(),
            trimmed.as_bytes(),
        )
        .await;

        match forward_res {
            Ok((status, new_sid, resp_bytes)) => {
                if let Some(sid) = new_sid {
                    session_id = Some(sid);
                }
                if is_notification && status.is_success() {
                    continue;
                }
                let replies = decode_proxy_response_frames(status, &resp_bytes, &req_id);
                for frame in replies {
                    write_jsonrpc_line(&mut output, &frame).await?;
                }
            }
            Err(_) => {
                if !is_notification {
                    let err_line = json!({
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "error": {
                            "code": JSONRPC_ERR_UPSTREAM,
                            "message": "failed to connect to local Kode MCP broker"
                        }
                    });
                    write_jsonrpc_line(&mut output, &err_line).await?;
                }
            }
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

async fn forward_stdio_message(
    http_client: &Client,
    args: &StdioProxyArgs,
    config: &StdioEnvConfig,
    session_id: Option<&str>,
    payload: &[u8],
) -> Result<(StatusCode, Option<String>, Vec<u8>)> {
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
            let resp = req.send().await?;
            let status = resp.status();
            let new_sid = resp
                .headers()
                .get("mcp-session-id")
                .and_then(|v| v.to_str().ok())
                .map(str::to_owned);
            let bytes = resp.bytes().await?.to_vec();
            Ok((status, new_sid, bytes))
        }
        StdioBrokerTarget::UnixSocket(sock_path) => {
            forward_over_unix_socket(
                sock_path,
                &args.grant_id,
                args.server_name.as_deref(),
                &config.grant_token,
                session_id,
                payload,
            )
            .await
        }
    }
}

#[cfg(unix)]
async fn forward_over_unix_socket(
    sock_path: &Path,
    grant_id: &str,
    server_name: Option<&str>,
    grant_token: &str,
    session_id: Option<&str>,
    payload: &[u8],
) -> Result<(StatusCode, Option<String>, Vec<u8>)> {
    let stream = tokio::net::UnixStream::connect(sock_path).await?;
    let (read_half, mut write_half) = stream.into_split();

    let path = match server_name.map(str::trim).filter(|s| !s.is_empty()) {
        Some(srv) => format!("/mcp/{grant_id}/{srv}"),
        None => format!("/mcp/{grant_id}"),
    };

    let mut req_head = format!(
        "POST {path} HTTP/1.1\r\n\
         Host: localhost\r\n\
         Content-Type: application/json\r\n\
         Accept: application/json, text/event-stream\r\n\
         {HEADER_GRANT_TOKEN}: {grant_token}\r\n\
         {HEADER_GRANT_ID}: {grant_id}\r\n\
         Content-Length: {}\r\n\
         Connection: close\r\n",
        payload.len()
    );
    if let Some(sid) = session_id {
        req_head.push_str(&format!("mcp-session-id: {sid}\r\n"));
    }
    req_head.push_str("\r\n");

    write_half.write_all(req_head.as_bytes()).await?;
    write_half.write_all(payload).await?;
    write_half.flush().await?;

    let mut reader = BufReader::new(read_half);
    let mut status_line = String::new();
    reader.read_line(&mut status_line).await?;
    let code_u16 = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())
        .context("invalid HTTP status line from UDS broker")?;
    let status = StatusCode::from_u16(code_u16)?;

    let mut content_length: Option<usize> = None;
    let mut mcp_sid: Option<String> = None;
    loop {
        let mut line = String::new();
        let n = reader.read_line(&mut line).await?;
        if n == 0 {
            break;
        }
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            break;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            let k_trim = k.trim();
            let v_trim = v.trim();
            if k_trim.eq_ignore_ascii_case("content-length") {
                content_length = v_trim.parse::<usize>().ok();
            } else if k_trim.eq_ignore_ascii_case("mcp-session-id") {
                mcp_sid = Some(v_trim.to_owned());
            }
        }
    }

    let body = if let Some(len) = content_length {
        ensure!(len <= MAX_PROXY_BODY_BYTES, "UDS response exceeds size limit");
        let mut buf = vec![0u8; len];
        reader.read_exact(&mut buf).await?;
        buf
    } else {
        let mut buf = Vec::new();
        reader.read_to_end(&mut buf).await?;
        buf
    };

    Ok((status, mcp_sid, body))
}

#[cfg(not(unix))]
async fn forward_over_unix_socket(
    _sock_path: &Path,
    _grant_id: &str,
    _server_name: Option<&str>,
    _grant_token: &str,
    _session_id: Option<&str>,
    _payload: &[u8],
) -> Result<(StatusCode, Option<String>, Vec<u8>)> {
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
    use axum::{routing::post, Json};
    use std::collections::BTreeMap;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[tokio::test]
    async fn loopback_only_bind_host_rebinding_defense_and_constant_time_token_injection() {
        let tmp = tempfile::tempdir().unwrap();
        let broker = McpAuthBroker::with_vault_only(tmp.path().join("vault"));

        // Non-loopback / wildcard bind must fail closed!
        assert!(McpProxyServer::start_on_addr(
            broker.clone(),
            SocketAddr::from(([0, 0, 0, 0], 0)),
            None,
        )
        .await
        .is_err());

        // Mock upstream MCP server verifying injected Protected Header & absence of grant_token.
        let upstream_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_addr = upstream_listener.local_addr().unwrap();
        let upstream_url = format!("http://{upstream_addr}/tapd/");

        let upstream_app = Router::new().route(
            "/tapd/",
            post(|headers: HeaderMap, Json(req): Json<Value>| async move {
                // Local grant token header MUST NEVER leak to upstream!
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
        assert_eq!(ep.listen_addr.ip(), IpAddr::V4(Ipv4Addr::LOCALHOST));

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let sock = ep.socket_path.as_ref().expect("UDS socket created");
            let mode = std::fs::metadata(sock).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "UDS socket must have 0600 permissions");
        }

        let client = Client::new();
        let child_url = ep.grant_http_url(&child_ro.grant_id, Some("tapd"));

        // 1) Forged Host header (DNS rebinding attack) must be rejected with 403!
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

        // 2) Browser Origin header must be rejected with 403!
        let origin_resp = client
            .post(&child_url)
            .header(header::ORIGIN, "https://malicious.site")
            .header(HEADER_GRANT_TOKEN, &child_ro.grant_token)
            .json(&json!({"jsonrpc":"2.0","id":1,"method":"ping"}))
            .send()
            .await
            .unwrap();
        assert_eq!(origin_resp.status(), StatusCode::FORBIDDEN);

        // 3) Invalid or missing grant token must be rejected with 401!
        let bad_tok_resp = client
            .post(&child_url)
            .bearer_auth("kmg_forged_wrong_token")
            .json(&json!({"jsonrpc":"2.0","id":1,"method":"ping"}))
            .send()
            .await
            .unwrap();
        assert_eq!(bad_tok_resp.status(), StatusCode::UNAUTHORIZED);

        // 4) Valid `tools/list` populates tool annotations; `get_story` succeeds, `delete_story` fails closed!
        let list_reply: Value = client
            .post(&child_url)
            .bearer_auth(&child_ro.grant_token)
            .json(&json!({"jsonrpc":"2.0","id":10,"method":"tools/list"}))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(list_reply["result"]["tools"][0]["name"], "get_story");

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

        let ro_blocked = client
            .post(&child_url)
            .header(HEADER_GRANT_TOKEN, &child_ro.grant_token)
            .json(&json!({"jsonrpc":"2.0","id":12,"method":"tools/call","params":{"name":"delete_story"}}))
            .send()
            .await
            .unwrap();
        assert_eq!(ro_blocked.status(), StatusCode::FORBIDDEN);
        let ro_err_json: Value = ro_blocked.json().await.unwrap();
        assert_eq!(ro_err_json["error"]["code"], JSONRPC_ERR_READ_ONLY);

        // 5) Cascading revocation: revoking `parent` immediately makes running proxy return 401 on `child_ro`!
        broker.revoke_grant(&parent.grant_id);
        let after_revoke = client
            .post(&child_url)
            .header(HEADER_GRANT_TOKEN, &child_ro.grant_token)
            .json(&json!({"jsonrpc":"2.0","id":13,"method":"tools/call","params":{"name":"get_story"}}))
            .send()
            .await
            .unwrap();
        assert_eq!(after_revoke.status(), StatusCode::UNAUTHORIZED);
        let revoke_body: Value = after_revoke.json().await.unwrap();
        assert_eq!(revoke_body["error"]["code"], JSONRPC_ERR_UNAUTHORIZED);

        proxy.shutdown();
        upstream_task.abort();
    }

    #[tokio::test]
    async fn proxy_retries_once_on_upstream_401_by_refreshing_oauth_token() {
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
                        c.fetch_add(1, Ordering::SeqCst);
                        Json(json!({
                            "access_token": "fresh_after_401_token",
                            "refresh_token": "rt_2",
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
                    if auth == "Bearer fresh_after_401_token" {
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
                    refresh_token: Some("rt_1".into()),
                    token_type: "Bearer".into(),
                    expires_at: Some(crate::now_ms() + 600_000), // Not locally expired yet!
                    client_id: "cid".into(),
                    client_secret: None,
                    token_endpoint: format!("{base}/oauth/token"),
                    authorization_endpoint: None,
                    registration_endpoint: None,
                    issuer: None,
                    resource: None,
                    scope: None,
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
        let res: Value = Client::new()
            .post(&url)
            .bearer_auth(&minted.grant_token)
            .json(&json!({"jsonrpc":"2.0","id":99,"method":"ping"}))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(res["result"]["ok"], true);
        assert_eq!(refresh_count.load(Ordering::SeqCst), 1);

        proxy.shutdown();
        srv.abort();
    }

    #[tokio::test]
    async fn stdio_bridge_reads_token_from_env_rejects_argv_secrets_and_bridges_uds_and_http() {
        // 1) Argv validation: any secret/URL flag or `kmg_` token in `--grant` must be rejected!
        for bad_argv in [
            vec!["--grant", "kmg_secret_token_in_argv"],
            vec!["--grant", "grant_123", "--token", "kmg_secret"],
            vec!["--grant", "grant_123", "--grant-token=kmg_secret"],
            vec!["--grant", "grant_123", "--broker-url", "http://127.0.0.1:9999"],
            vec!["--grant", "grant_123", "--socket=/tmp/x.sock"],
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

        // Non-loopback KODE_MCP_BROKER_URL exfiltration attempts must fail closed!
        for bad_url in [
            "https://evil.example.com/mcp",
            "http://localhost:12345/mcp",
            "http://127.0.0.1@evil.example.com:12345/mcp",
            "http://127.0.0.1:12345/mcp?leak=1",
        ] {
            assert!(validate_loopback_broker_url(bad_url, "grant_abc123", None).is_err());
        }

        // 2) proxy_definition(...) must NEVER contain upstream secrets or grant tokens!
        let upstream_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_addr = upstream_listener.local_addr().unwrap();
        let upstream_app = Router::new().route(
            "/mcp",
            post(|headers: HeaderMap, Json(req): Json<Value>| async move {
                assert_eq!(
                    headers.get("x-custom-secret").and_then(|v| v.to_str().ok()),
                    Some("super_protected_header_value_777")
                );
                Json(json!({
                    "jsonrpc": "2.0",
                    "id": req["id"],
                    "result": {"protocolVersion": "2025-11-25", "echoMethod": req["method"]}
                }))
            }),
        );
        let upstream_srv = tokio::spawn(async move {
            let _ = axum::serve(upstream_listener, upstream_app).await;
        });

        let tmp = tempfile::tempdir().unwrap();
        let broker = McpAuthBroker::with_vault_only(tmp.path().join("vault"));
        let mut custom_headers = BTreeMap::new();
        custom_headers.insert(
            "X-Custom-Secret".into(),
            "super_protected_header_value_777".into(),
        );
        broker
            .set_credential(
                &format!("http://{upstream_addr}/mcp"),
                None,
                CredentialSecret::CustomHeaders {
                    headers: custom_headers,
                },
            )
            .unwrap();

        let minted = broker
            .mint_grant(
                GrantSource::Endpoint {
                    endpoint: format!("http://{upstream_addr}/mcp"),
                    account_label: None,
                    server_name: Some("knot".into()),
                    inherit_to_children: false,
                    extra_servers: BTreeMap::new(),
                },
                GrantScope::default(),
            )
            .unwrap();

        let mut proxy = McpProxyServer::start(broker.clone(), Some(&tmp.path().join("uds")))
            .await
            .unwrap();
        let ep = proxy.endpoints();

        let def = proxy_definition(
            "knot-mcp",
            &minted.grant_id,
            Some("knot"),
            Some(Path::new("/usr/local/bin/kode")),
            Some(&ep),
        );
        let serialized_all = format!(
            "{} {} {} {:?} {}",
            serde_json::to_string(&def).unwrap(),
            def.to_acp_entry(),
            def.to_cli_mcp_json(true),
            def.to_http_mcp_json(),
            def.to_codex_toml_table()
        );
        assert!(!serialized_all.contains("super_protected_header_value_777"));
        assert!(!serialized_all.contains(&minted.grant_token));
        assert_eq!(
            def.args,
            vec!["--mcp-proxy", "--grant", &minted.grant_id, "--server", "knot"]
        );

        // 3) End-to-end stdio bridge over Unix Domain Socket (sandbox-friendly!) AND HTTP loopback:
        let stdio_args = parse_stdio_cli_args(["--grant", &minted.grant_id, "--server", "knot"]).unwrap();

        #[cfg(unix)]
        {
            let sock_str = ep
                .socket_path
                .as_ref()
                .unwrap()
                .to_string_lossy()
                .into_owned();
            let uds_cfg = resolve_stdio_env_config(&stdio_args, |k| match k {
                ENV_GRANT_TOKEN => Some(minted.grant_token.clone()),
                ENV_BROKER_SOCKET => Some(sock_str.clone()),
                _ => None,
            })
            .unwrap();

            let input_lines = b"{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\",\"params\":{}}\n\
                                {\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}\n";
            let mut out_buf = Vec::new();
            run_stdio_bridge(
                stdio_args.clone(),
                uds_cfg,
                BufReader::new(&input_lines[..]),
                &mut out_buf,
            )
            .await
            .unwrap();

            let out_str = String::from_utf8(out_buf).unwrap();
            let lines: Vec<&str> = out_str.lines().collect();
            assert_eq!(lines.len(), 1, "notification must not emit a response line");
            let reply: Value = serde_json::from_str(lines[0]).unwrap();
            assert_eq!(reply["id"], 1);
            assert_eq!(reply["result"]["echoMethod"], "initialize");
        }

        // Now revoke the grant and run over HTTP loopback -> stdio bridge immediately emits JSON-RPC -32001 auth error!
        broker.revoke_grant(&minted.grant_id);
        let http_cfg = resolve_stdio_env_config(&stdio_args, |k| match k {
            ENV_GRANT_TOKEN => Some(minted.grant_token.clone()),
            ENV_BROKER_URL => Some(ep.base_http_url.clone()),
            _ => None,
        })
        .unwrap();
        let req_after_revoke = b"{\"jsonrpc\":\"2.0\",\"id\":42,\"method\":\"tools/list\"}\n";
        let mut out_revoked = Vec::new();
        run_stdio_bridge(
            stdio_args,
            http_cfg,
            BufReader::new(&req_after_revoke[..]),
            &mut out_revoked,
        )
        .await
        .unwrap();
        let err_reply: Value =
            serde_json::from_str(std::str::from_utf8(&out_revoked).unwrap().trim()).unwrap();
        assert_eq!(err_reply["id"], 42);
        assert_eq!(err_reply["error"]["code"], JSONRPC_ERR_UNAUTHORIZED);

        proxy.shutdown();
        upstream_srv.abort();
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

        // All three work initially.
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

        // Disabling inheritToChildren immediately revokes child & grandchild on the live proxy,
        // while parent continues working!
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

        // Revoking the parent credential immediately revokes parent on the next request too!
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
}
