//! Phase 11.3:`RemoteTransport` — 通过 kode 协议(`.specops/specs/remote-protocol.md`)连远端
//! 另一个 GUI 实例的 Rust bridge。
//!
//! ## 架构(必读)
//!
//! ```text
//!                                          REST (reqwest)
//!  ┌────────────┐  spawn/write/resize/kill ───────────────────► ┌──────────────┐
//!  │ Tauri cmd  │                                               │ remote server│
//!  │ commands.rs│  WS pty_bytes / meta / exited (tungstenite)   │ (Rust/Go)    │
//!  │            │ ◄──────────────────────────────────────────── │              │
//!  └─────┬──────┘                                               └──────────────┘
//!        │ core_tx (CoreEvent::PtyBytes / PtyExited / JsonlMeta / BusEvent)
//!        ▼
//!  ┌────────────────────────────────────────────────────────┐
//!  │ spawn_event_router  →  byte_buffers  →  Channel<Vec<u8>>│  (前端 xterm 渲染)
//!  └────────────────────────────────────────────────────────┘
//! ```
//!
//! 关键点:
//!
//! 1. **字节流走 `core_tx`,不绕开 spawn_event_router**。这样远端字节走的路径
//!    与本地 PTY **完全一样** —— vt100 parser 喂入、coalesce loop、Channel send,
//!    前端 xterm 收到的字节流没有"来源"概念。
//!
//! 2. **session_id 双重映射**:服务端有自己的 `id`(uint64),GUI 这边也有自己的
//!    `SessionId`。**目前直接用服务端 id 当 GUI id**(简单,且 server 与本地
//!    BridgeCtx::next_id 都 atomic 不冲突 —— 本地 next_id 从 1 开始,远端如果
//!    spawn 出 2 而本地正好也分配到 2 就会撞)。Phase 11.4 会引入 namespace map
//!    `(EndpointId, server_id) → local_id`。**当前实现的限制**:同时连远端 +
//!    本地开 tab 时,session_id 可能撞,后果是 `ctx.sessions` 里被覆盖。本期只
//!    保证测试场景不撞(测试里 RemoteTransport 用单独的 ctx),生产 GUI 多 endpoint
//!    场景由 11.4 解决。
//!
//! 3. **WS 连接 lazy 启动**:第一次 spawn 触发 `ensure_ws_started`;后续重连由
//!    内部 task 自治,RemoteTransport drop 时 cancel。
//!
//! 4. **断线重连不丢事件**:重连后调 `GET /history?from=<last_event_ts_ms>` 拉漏
//!    掉的事件回灌。`pty_bytes` 协议契约不在 history 中(§5.3),所以漏掉的字节
//!    无法补 —— 但 vt100 parser 是状态机,客户端短时断线对屏幕影响有限,11.5
//!    UI 会在断线超阈值时显示"屏幕已过时,按 Cmd+R 重画"提示。

use std::collections::HashMap;
use std::sync::{Arc, Weak};
use std::time::Duration;

use async_trait::async_trait;
use base64::Engine;
use futures_util::{SinkExt, StreamExt};
use kode_bridge::EventEnvelope;
use kode_core::{
    CoreEvent, EndpointId, SessionId, SessionTransport, SpawnSpec, SpawnedSession, TransportError,
};
use kode_protocol::{
    CursorState, HeartbeatPayload, MissedPayload, ProtocolHello, StreamTracker,
    CONNECTION_HELLO_EVENT, STREAM_HEARTBEAT_EVENT, STREAM_MISSED_EVENT,
};
use parking_lot::Mutex;
use serde_json::{json, Value};
use tauri::ipc::Channel;
use tokio::sync::mpsc;

use tokio_tungstenite::tungstenite::protocol::Message as WsMessage;

/// `RemoteTransport::rest_get` 的错误。`status` = `Some(code)` 表示 server 返回了
/// HTTP 响应但非 2xx;`None` 表示连接 / 隧道 / 解码层失败(没拿到 HTTP 状态)。
///
/// 调用方可以用 `err.status == Some(404)` 可靠区分 "路径不存在" 与其它错误,
/// 不依赖错误字符串格式(参见 plan P1 修正)。
#[derive(Debug)]
pub struct RestError {
    pub status: Option<u16>,
    pub message: String,
}

impl std::fmt::Display for RestError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self.status {
            Some(s) => write!(f, "http {s}: {}", self.message),
            None => write!(f, "{}", self.message),
        }
    }
}

/// 远端 endpoint 的连接配置。Phase 11.4 会从 `~/.kode/config.toml` +
/// keyring 拼出来;现在直接由调用方/测试构造。
#[derive(Debug, Clone)]
pub struct RemoteConfig {
    /// 用户起的 endpoint id(`EndpointId::Remote { id }` 的 id),用于 log
    pub id: String,
    /// 形如 `http://127.0.0.1:9870` 或 `https://dev.tail-xxxx.ts.net`。
    ///
    /// **SSH 隧道模式下**这里是「远端视角」的 url(远端 server 自己监听的地址);
    /// 真正连接用的本地 url 由 `RemoteTransport::ensure_tunnel` 在运行时把 host:port
    /// rewrite 成 `127.0.0.1:<动态本地端口>`。
    pub base_url: String,
    /// bearer token(协议 §3)
    pub token: String,
    /// 重连退避序列(秒)。空 = 用默认 [1, 2, 5, 10, 30]
    pub reconnect_backoff_secs: Vec<u64>,
    /// `Some` = 走本机 bridge 的 `/api/v1/nodes/:node/...` 代理;凭据是本机
    /// admin token,远端 link_token 只在 bridge 内部使用。`None` = 旧直连模式。
    pub node: Option<String>,
}

impl RemoteConfig {
    fn usage_host_key(&self) -> String {
        match &self.node {
            Some(node) => format!("node:{node}"),
            None => format!("url:{}", self.base_url.trim_end_matches('/')),
        }
    }
    /// 从给定 base url 拼 WS url。`base` 由 caller 解析(直连 = `base_url`;
    /// SSH 模式 = 隧道 rewrite 后的本地 url)。
    fn ws_url_for(&self, base: &str) -> String {
        if base.contains("/api/v1/nodes/") {
            return format!(
                "{base}/ws?token={}",
                url::form_urlencoded::byte_serialize(self.token.as_bytes()).collect::<String>()
            );
        }
        let base = base.strip_suffix('/').unwrap_or(base);
        let scheme = if base.starts_with("https://") {
            "wss://"
        } else {
            "ws://"
        };
        let host = base
            .trim_start_matches("https://")
            .trim_start_matches("http://");
        format!(
            "{scheme}{host}/ws?token={}",
            url::form_urlencoded::byte_serialize(self.token.as_bytes()).collect::<String>()
        )
    }

    fn rest_url_for(base: &str, path: &str) -> String {
        let base = base.strip_suffix('/').unwrap_or(base);
        if base.contains("/api/v1/nodes/") {
            let tail = path
                .strip_prefix("/api/v1/")
                .unwrap_or_else(|| path.trim_start_matches('/'));
            return format!("{base}/{tail}");
        }
        format!("{base}{path}")
    }

    fn backoff_secs(&self) -> Vec<u64> {
        if self.reconnect_backoff_secs.is_empty() {
            vec![1, 2, 5, 10, 30]
        } else {
            self.reconnect_backoff_secs.clone()
        }
    }
}

/// P0.3 `news / seen / noted` ledger: the GUI's in-process bridge
/// (`commands.rs`) and every `RemoteTransport` endpoint share one reqwest
/// client + bearer token + legacy 404 fallback path.
pub fn cursor_http_client() -> reqwest::Client {
    reqwest::Client::builder()
        // 单条请求超时给 30s — 协议端点都很快,慢就是网烂,早失败比僵着好
        .timeout(Duration::from_secs(30))
        // connect 用更短的 — 失败后由重连 / 上层重试
        .connect_timeout(Duration::from_secs(10))
        .build()
        .expect("reqwest client should build")
}

/// Percent-encode one path segment; DSH / messaging session ids are strings.
fn encode_path_segment(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// Path of the bridge's three-cursor endpoint.
pub fn cursor_path(session_id: &str) -> Result<String, RestError> {
    if session_id.is_empty() || session_id.len() > 160 {
        return Err(RestError {
            status: None,
            message: "session identity required".into(),
        });
    }
    Ok(format!(
        "/api/v1/messaging/sessions/{}/cursor",
        encode_path_segment(session_id)
    ))
}

/// POST body carries exactly the supplied seq cursors. Empty payloads are
/// rejected locally (the bridge answers 400 for them too), and no clamping or
/// deduplication happens here — monotonicity belongs to the ledger store.
pub fn cursor_advance_body(seen: Option<u64>, noted: Option<u64>) -> Result<Value, RestError> {
    if seen.is_none() && noted.is_none() {
        return Err(RestError {
            status: None,
            message: "at least one of seen or noted is required".into(),
        });
    }
    let mut body = serde_json::Map::new();
    if let Some(seen) = seen {
        body.insert("seen".into(), json!(seen));
    }
    if let Some(noted) = noted {
        body.insert("noted".into(), json!(noted));
    }
    Ok(Value::Object(body))
}

/// `advance = None` → GET; `Some(body)` → POST. A 404 from an older bridge is
/// a silent no-op (`Ok(None)`) plus a lightweight observation marker, so
/// tab-switch / Agent cursor updates never block the UI.
pub async fn request_session_cursor(
    http: &reqwest::Client,
    base_url: &str,
    token: &str,
    session_id: &str,
    advance: Option<Value>,
) -> Result<Option<CursorState>, RestError> {
    let url = RemoteConfig::rest_url_for(base_url, &cursor_path(session_id)?);
    let request = match &advance {
        Some(body) => http.post(&url).bearer_auth(token).json(body),
        None => http.get(&url).bearer_auth(token),
    };
    let resp = request.send().await.map_err(|e| RestError {
        status: None,
        message: format!("session cursor {session_id}: {e}"),
    })?;
    let status = resp.status();
    if status == reqwest::StatusCode::NOT_FOUND {
        tracing::debug!(
            legacy_fallback = "gui.cursor.unavailable",
            session_id = %session_id,
            "legacy bridge has no session cursor endpoint; skipping cursor update"
        );
        return Ok(None);
    }
    if !status.is_success() {
        return Err(RestError {
            status: Some(status.as_u16()),
            message: resp.text().await.unwrap_or_default(),
        });
    }
    let value = resp.json::<Value>().await.map_err(|e| RestError {
        status: None,
        message: format!("decode session cursor {session_id}: {e}"),
    })?;
    serde_json::from_value::<CursorState>(value)
        .map(Some)
        .map_err(|e| RestError {
            status: None,
            message: format!("decode session cursor {session_id}: {e}"),
        })
}

/// `Arc<RemoteTransport>` 在 RemoteTransport drop 时关闭 WS 后台任务。
/// 这样多个 spawn 命令共享同一个 transport 时,只在最后一个 Arc drop 后才停 WS。
pub struct RemoteTransport {
    cfg: RemoteConfig,
    http: reqwest::Client,
    /// 把远端事件转成 `CoreEvent` 灌进本地 GUI 路由。
    /// 复用 `BridgeCtx::core_tx` —— 本地 PTY 走的同一条管子。
    core_tx: mpsc::UnboundedSender<CoreEvent>,
    /// WS 后台 task 句柄。`None` = 还没启;启过之后不再换。
    /// drop 时 abort()。
    /// 用 `tauri::async_runtime::JoinHandle`(不是 `tokio::task::JoinHandle`)
    /// 以支持从 Tauri setup 钩子(macOS main thread,无 Tokio reactor)启动任务。
    ws_task: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
    /// 重连追踪:断线时记最后一次见到的业务事件 ts(毫秒),重连后用 `?from=<ts>` 拉历史。
    /// 控制帧(hello / heartbeat / missed)的 ts 是墙钟心跳,**不**推进这个游标。
    last_event_ts_ms: Arc<Mutex<u64>>,
    /// kode.json/v1 语义序号水位:`should_deliver` 丢掉 `seq <= snapshot_floor` 的
    /// 过期帧,`heartbeat` / `hello` / `on_snapshot` 推进 last_seq 供 `after_seq` 补拉。
    /// PTY 字节帧不带 seq,完全不碰它(热路径隔离)。
    stream_tracker: Arc<Mutex<StreamTracker>>,
    /// `stream.missed` 请求的重同步标记;无 Tokio reactor 或拿不到 `Arc<Self>` 时
    /// 由 ws_loop 在下一轮连接补拉,避免 handle_envelope 里直接 await。
    resync_pending: Arc<Mutex<bool>>,
    /// `stream.missed` 抬高 snapshot_floor 之前已经见过的最后语义序号。
    /// 补拉必须从这个序号之后拉(而不是从 snapshot_seq 之后拉),才能把
    /// `(prev_seq, snapshot_seq]` 区间里被 lag 吞掉的 per-session 事件找回来。
    resync_after_seq: Arc<Mutex<Option<u64>>>,
    /// 同一时刻只允许一个补拉任务在飞,防止 `stream.missed` 风暴打爆 REST。
    resync_in_flight: Arc<Mutex<bool>>,
    /// **Session ID 命名空间隔离** — 解决 remote server_id 与本地 alloc_id() 碰撞:
    ///
    /// 本地 alloc_id() 从 1 开始递增;remote server 也从 1 开始 → spawn 第一个 local tab
    /// 和第一个 remote tab 都会拿到 id=1,Svelte `{#each (t.id)}` 键碰撞 → crash。
    ///
    /// 修复:spawn 时用 `id_alloc` 拿一个**本地 GUI 命名空间**里的唯一 id 作为 local_id,
    /// 同时在 `session_id_map` 里记 local_id → server_id。REST 调用(write/resize/kill)
    /// 和 WS 事件(pty_bytes/meta/exited)都通过 `session_id_map` 做双向翻译。
    session_id_map: Arc<Mutex<HashMap<u64, SessionId>>>,
    /// local_id → server_id 反向映射,供 write/resize/kill REST 路由用。
    server_id_map: Arc<Mutex<HashMap<SessionId, u64>>>,
    /// A deploy may replace the endpoint's server and session ID namespace.
    deployment: tokio::sync::RwLock<()>,
    /// 本地 session ID 分配器 — 与 BridgeCtx::alloc_id() 共享同一计数器,
    /// 保证 Local + 所有 Remote endpoint 的 session id 在整个 GUI 进程里唯一。
    id_alloc: Arc<dyn Fn() -> SessionId + Send + Sync>,
    /// 指向自身的 Weak,用于 SSH 懒加载模式下从 `&self` 方法(spawn)里启动
    /// 需要 `Arc<Self>` 的 WS 后台任务。`start_background_tasks` 注册时填。
    self_weak: Mutex<Weak<RemoteTransport>>,
}

impl RemoteTransport {
    pub fn usage_host_key(&self) -> String {
        self.cfg.usage_host_key()
    }
    pub fn new(
        cfg: RemoteConfig,
        core_tx: mpsc::UnboundedSender<CoreEvent>,
        id_alloc: Arc<dyn Fn() -> SessionId + Send + Sync>,
    ) -> Self {
        let http = cursor_http_client();
        Self {
            cfg,
            http,
            core_tx,
            ws_task: Mutex::new(None),
            last_event_ts_ms: Arc::new(Mutex::new(0)),
            stream_tracker: Arc::new(Mutex::new(StreamTracker::new(0))),
            resync_pending: Arc::new(Mutex::new(false)),
            resync_after_seq: Arc::new(Mutex::new(None)),
            resync_in_flight: Arc::new(Mutex::new(false)),
            session_id_map: Arc::new(Mutex::new(HashMap::new())),
            server_id_map: Arc::new(Mutex::new(HashMap::new())),
            deployment: tokio::sync::RwLock::new(()),
            id_alloc,
            self_weak: Mutex::new(Weak::new()),
        }
    }

    /// 节点代理模式:注册时不起 WS,推迟到首次 spawn(与旧懒加载行为一致)。
    pub fn is_node_mode(&self) -> bool {
        self.cfg.node.is_some()
    }

    pub fn begin_deployment(&self) -> Result<tokio::sync::RwLockWriteGuard<'_, ()>, String> {
        let guard = self.deployment.try_write().map_err(|_| "An SSH terminal is opening. Retry the upgrade when it has opened.")?;
        if !self.server_id_map.lock().is_empty() {
            return Err("Close the open terminal tabs for this SSH host before switching its backend.".into());
        }
        Ok(guard)
    }

    async fn require_agent_authority_at(&self, base: &str) -> Result<Option<String>, String> {
        if !self.is_node_mode() {
            return Ok(None);
        }
        let (client, document, token) = crate::workbench_state::connection().await.map_err(|e| e.to_string())?;
        let origin = document.trim_end_matches("/workbench/documents/session-index");
        let local: Value = client.get(format!("{origin}/node")).bearer_auth(token)
            .send().await.map_err(|e| e.to_string())?
            .error_for_status().map_err(|e| e.to_string())?
            .json().await.map_err(|e| e.to_string())?;
        let owner = local["node_id"].as_str().filter(|_| local["agent_configuration_authority"] == true)
            .ok_or("Update the local Kode backend to manage SSH Agent settings")?;
        let remote = self.http.get(RemoteConfig::rest_url_for(base, "/api/v1/messaging/workbench/agent-authority"))
            .bearer_auth(&self.cfg.token).send().await.map_err(|e| e.to_string())?;
        const PAIR: &str = "Update and pair this SSH host in Kode settings to use this computer’s Agent configuration";
        let remote: Value = remote.error_for_status().map_err(|_| PAIR.to_owned())?
            .json().await.map_err(|_| PAIR.to_owned())?;
        if remote["node_id"].as_str() != Some(owner) {
            return Err(PAIR.into());
        }
        Ok(Some(owner.to_owned()))
    }

    pub async fn agent_directory(&self, path: &str) -> Result<Value, String> {
        let base = self.ensure_tunnel().await?;
        self.require_agent_authority_at(&base).await?;
        let response = self.http.get(RemoteConfig::rest_url_for(&base, path))
            .bearer_auth(&self.cfg.token).send().await.map_err(|e| e.to_string())?;
        if !response.status().is_success() {
            return Err(response.text().await.unwrap_or_else(|e| e.to_string()));
        }
        response.json().await.map_err(|e| e.to_string())
    }

    /// local_id → server_id のルックアップ。write_input / resize / kill で使う。
    fn server_id_for(&self, local_id: SessionId) -> Option<u64> {
        self.server_id_map.lock().get(&local_id).copied()
    }

    /// 返回请求用的 base:节点代理模式给本机 bridge 的 node 前缀,
    /// 直连模式原样返回。GUI 不再持有 SSH 隧道或远端 admin token。
    async fn ensure_tunnel(&self) -> Result<String, String> {
        match &self.cfg.node {
            Some(node) => Ok(crate::hosts_client::node_base(node)),
            None => Ok(self.cfg.base_url.clone()),
        }
    }

    /// 通过 transport 的长连接隧道(ensure_tunnel)发 GET 请求到 bridge。
    ///
    /// path 形如 `"/api/v1/fs/list"`;query 是 query string 键值对。
    /// 复用 `ensure_tunnel()` 的长连接 SSH 隧道(SSH 模式下不在调用方每次新建),
    /// 直连模式零开销(直接返回 `cfg.base_url`)。
    ///
    /// 错误:`RestError { status: None }` = 隧道 / 网络 / 解码失败;
    /// `RestError { status: Some(code) }` = server 返回非 2xx HTTP。
    /// 调用方可 `err.status == Some(404)` 区分 "路径不存在"。
    pub async fn rest_get(&self, path: &str, query: &[(&str, &str)]) -> Result<Value, RestError> {
        let base = self.ensure_tunnel().await.map_err(|e| RestError {
            status: None,
            message: format!("ssh tunnel: {e}"),
        })?;
        let url = RemoteConfig::rest_url_for(&base, path);
        let resp = self
            .http
            .get(&url)
            .bearer_auth(&self.cfg.token)
            .query(query)
            .send()
            .await
            .map_err(|e| RestError {
                status: None,
                message: format!("rest_get {path}: {e}"),
            })?;
        let status = resp.status();
        if !status.is_success() {
            let detail = resp.text().await.unwrap_or_default();
            return Err(RestError {
                status: Some(status.as_u16()),
                message: detail,
            });
        }
        resp.json::<Value>().await.map_err(|e| RestError {
            status: None,
            message: format!("decode {path}: {e}"),
        })
    }

    pub async fn rest_post(&self, path: &str, body: Value) -> Result<Value, RestError> {
        self.rest_update(reqwest::Method::POST, path, body).await
    }

    pub async fn rename_session(&self, id: SessionId, title: &str) -> Result<(), String> {
        let server_id = self.server_id_for(id).ok_or_else(|| format!("unmapped remote session {id}"))?;
        self.rest_update(reqwest::Method::PATCH, &format!("/api/v1/sessions/{server_id}"), serde_json::json!({"title":title}))
            .await.map_err(|e| e.to_string())?;
        Ok(())
    }

    async fn rest_update(&self, method: reqwest::Method, path: &str, body: Value) -> Result<Value, RestError> {
        let base = self.ensure_tunnel().await.map_err(|e| RestError {
            status: None,
            message: format!("ssh tunnel: {e}"),
        })?;
        let url = RemoteConfig::rest_url_for(&base, path);
        let resp = self
            .http
            .request(method, &url)
            .bearer_auth(&self.cfg.token)
            .json(&body)
            .send()
            .await
            .map_err(|e| RestError {
                status: None,
                message: format!("update {path}: {e}"),
            })?;
        let status = resp.status();
        if !status.is_success() {
            let detail = resp.text().await.unwrap_or_default();
            return Err(RestError {
                status: Some(status.as_u16()),
                message: detail,
            });
        }
        resp.json::<Value>().await.map_err(|e| RestError {
            status: None,
            message: format!("decode {path}: {e}"),
        })
    }

    /// P0.3: read the `news / seen / noted` ledger on a remote endpoint.
    /// Reuses this transport's long-lived SSH tunnel, reqwest client and token.
    pub async fn get_session_cursor(
        &self,
        session_id: &str,
    ) -> Result<Option<CursorState>, RestError> {
        let base = self.cursor_base().await?;
        request_session_cursor(&self.http, &base, &self.cfg.token, session_id, None).await
    }

    /// P0.3: advance `seen` (GUI tab switch) and/or `noted` (Agent consumption).
    /// The bridge enforces monotonic MAX; the consumer only forwards verbatim u64 seq.
    pub async fn advance_session_cursor(
        &self,
        session_id: &str,
        seen: Option<u64>,
        noted: Option<u64>,
    ) -> Result<Option<CursorState>, RestError> {
        let body = cursor_advance_body(seen, noted)?;
        let base = self.cursor_base().await?;
        request_session_cursor(&self.http, &base, &self.cfg.token, session_id, Some(body)).await
    }

    async fn cursor_base(&self) -> Result<String, RestError> {
        self.ensure_tunnel().await.map_err(|e| RestError {
            status: None,
            message: format!("ssh tunnel: {e}"),
        })
    }

    pub async fn shell_spawn(&self, cwd: String, cols: u16, rows: u16) -> Result<u32, String> {
        let _deployment = self.deployment.try_read().map_err(|_| "Wait for the SSH backend upgrade before opening another terminal.")?;
        let base = self.ensure_tunnel().await?;
        let url = RemoteConfig::rest_url_for(&base, "/api/v1/shells");
        let resp = self
            .http
            .post(&url)
            .bearer_auth(&self.cfg.token)
            .json(&json!({ "cwd": cwd, "cols": cols, "rows": rows }))
            .send()
            .await
            .map_err(|e| format!("POST /shells: {e}"))?;
        let status = resp.status();
        if !status.is_success() {
            let detail = resp.text().await.unwrap_or_default();
            if status.as_u16() == 404 {
                return Err("remote bridge does not support shell terminals yet; redeploy/update kode-bridge on this endpoint".into());
            }
            return Err(format!("POST /shells http {status}: {detail}"));
        }
        let dto: Value = resp
            .json()
            .await
            .map_err(|e| format!("decode shell DTO: {e}"))?;
        dto.get("id")
            .and_then(|v| v.as_u64())
            .map(|v| v as u32)
            .ok_or_else(|| "missing id in shell response".to_string())
    }

    pub async fn shell_write(&self, id: u32, bytes: &[u8]) -> Result<(), String> {
        let base = self.ensure_tunnel().await?;
        let url = RemoteConfig::rest_url_for(&base, &format!("/api/v1/shells/{id}/input"));
        let bytes_b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
        let resp = self
            .http
            .post(&url)
            .bearer_auth(&self.cfg.token)
            .json(&json!({ "bytes_b64": bytes_b64 }))
            .send()
            .await
            .map_err(|e| format!("POST /shells/{id}/input: {e}"))?;
        let status = resp.status();
        if !status.is_success() {
            return Err(format!(
                "POST /shells/{id}/input http {status}: {}",
                resp.text().await.unwrap_or_default()
            ));
        }
        Ok(())
    }

    pub async fn shell_resize(&self, id: u32, cols: u16, rows: u16) -> Result<(), String> {
        let base = self.ensure_tunnel().await?;
        let url = RemoteConfig::rest_url_for(&base, &format!("/api/v1/shells/{id}/resize"));
        let resp = self
            .http
            .post(&url)
            .bearer_auth(&self.cfg.token)
            .json(&json!({ "cols": cols, "rows": rows }))
            .send()
            .await
            .map_err(|e| format!("POST /shells/{id}/resize: {e}"))?;
        let status = resp.status();
        if !status.is_success() {
            return Err(format!(
                "POST /shells/{id}/resize http {status}: {}",
                resp.text().await.unwrap_or_default()
            ));
        }
        Ok(())
    }

    pub async fn shell_kill(&self, id: u32) -> Result<(), String> {
        let base = self.ensure_tunnel().await?;
        let url = RemoteConfig::rest_url_for(&base, &format!("/api/v1/shells/{id}"));
        let resp = self
            .http
            .delete(&url)
            .bearer_auth(&self.cfg.token)
            .send()
            .await
            .map_err(|e| format!("DELETE /shells/{id}: {e}"))?;
        let status = resp.status();
        if !status.is_success() && status.as_u16() != 404 {
            return Err(format!(
                "DELETE /shells/{id} http {status}: {}",
                resp.text().await.unwrap_or_default()
            ));
        }
        Ok(())
    }

    pub async fn shell_snapshot(&self, id: u32) -> Result<Vec<u8>, String> {
        let base = self.ensure_tunnel().await?;
        let url = RemoteConfig::rest_url_for(&base, &format!("/api/v1/shells/{id}/snapshot"));
        let resp = self
            .http
            .get(&url)
            .bearer_auth(&self.cfg.token)
            .send()
            .await
            .map_err(|e| format!("GET /shells/{id}/snapshot: {e}"))?;
        let status = resp.status();
        if !status.is_success() {
            return Err(format!(
                "GET /shells/{id}/snapshot http {status}: {}",
                resp.text().await.unwrap_or_default()
            ));
        }
        let dto: Value = resp
            .json()
            .await
            .map_err(|e| format!("decode shell snapshot: {e}"))?;
        let b64 = dto.get("bytes_b64").and_then(|v| v.as_str()).unwrap_or("");
        base64::engine::general_purpose::STANDARD
            .decode(b64.as_bytes())
            .map_err(|e| format!("decode shell snapshot bytes: {e}"))
    }

    pub async fn shell_subscribe_bytes(
        &self,
        id: u32,
        on_bytes: Channel<Vec<u8>>,
    ) -> Result<tauri::async_runtime::JoinHandle<()>, String> {
        let base = self.ensure_tunnel().await?;
        let url = self.cfg.ws_url_for(&base);
        let (mut ws, _resp) = tokio_tungstenite::connect_async(&url)
            .await
            .map_err(|e| format!("shell ws connect: {e}"))?;
        if let Ok(snapshot) = self.shell_snapshot(id).await {
            if !snapshot.is_empty() {
                let _ = on_bytes.send(snapshot);
            }
        }
        let handle = tauri::async_runtime::spawn(async move {
            while let Some(msg) = ws.next().await {
                match msg {
                    Ok(WsMessage::Text(text)) => {
                        let Ok(env) = serde_json::from_str::<EventEnvelope>(&text) else {
                            continue;
                        };
                        if env.session_id != id as u64 || env.r#type != "shell.pty_bytes" {
                            continue;
                        }
                        let Some(b64) = env.payload.get("bytes_b64").and_then(|v| v.as_str())
                        else {
                            continue;
                        };
                        if let Ok(bytes) =
                            base64::engine::general_purpose::STANDARD.decode(b64.as_bytes())
                        {
                            let _ = on_bytes.send(bytes);
                        }
                    }
                    Ok(WsMessage::Close(_)) | Err(_) => break,
                    _ => {}
                }
            }
        });
        Ok(handle)
    }

    /// SSH 懒加载模式下从 `&self`(spawn)里拉起 WS:升级 `self_weak` → ensure_ws。
    /// 已起过则幂等。weak 失效(transport 正在 drop)→ 静默跳过。
    fn ensure_ws_lazy(&self) {
        let weak = self.self_weak.lock().clone();
        if let Some(arc) = weak.upgrade() {
            arc.ensure_ws_started();
        }
    }

    fn ensure_ws_started(self: &Arc<Self>) {
        let mut g = self.ws_task.lock();
        if g.is_some() {
            return;
        }
        let me = Arc::clone(self);
        // Must use `tauri::async_runtime::spawn` (not `tokio::spawn`) because
        // `ensure_ws_started` can be called from the Tauri setup hook on the
        // macOS main thread, which has no Tokio reactor.
        // `tauri::async_runtime::JoinHandle` ≡ `tokio::task::JoinHandle`.
        let handle = tauri::async_runtime::spawn(async move {
            me.ws_loop().await;
        });
        *g = Some(handle);
    }

    /// 长跑后台 task:连 WS → 收事件 → 灌 core_tx;断线退避重连;直到 transport drop。
    async fn ws_loop(self: Arc<Self>) {
        let backoff = self.cfg.backoff_secs();
        let mut attempt = 0usize;

        loop {
            match self.connect_and_pump().await {
                Ok(()) => {
                    // 正常关闭(对端关 / 主动 close)— 通常只发生在 transport drop,
                    // 但保险起见仍重连一次,真 drop 的话 spawn 已被 abort。
                    attempt = 0;
                }
                Err(e) => {
                    tracing::warn!(
                        endpoint = %self.cfg.id,
                        attempt,
                        error = %e,
                        "WS connection lost, will retry"
                    );
                }
            }

            // 重连前补 history(11.3.3):拉 last_ts 之后的事件,塞回 core_tx。
            // v1 优先用 tracker 的 after_seq,旧 host 靠 from 降级。stream.missed
            // 在连接仍活着时也会把这个标记置上,顺手在这里补一次。
            let from_ms = *self.last_event_ts_ms.lock();
            let missed_resync = std::mem::take(&mut *self.resync_pending.lock());
            if from_ms > 0 || missed_resync {
                if let Err(e) = self.fetch_history_since(from_ms).await {
                    tracing::warn!(
                        endpoint = %self.cfg.id,
                        error = %e,
                        "history backfill failed (will retry on next reconnect)"
                    );
                    // 补拉失败:留着标记下轮再试
                    if missed_resync {
                        *self.resync_pending.lock() = true;
                    }
                }
            }

            let wait = backoff
                .get(attempt)
                .copied()
                .unwrap_or_else(|| *backoff.last().unwrap_or(&30));
            tokio::time::sleep(Duration::from_secs(wait)).await;
            attempt = attempt.saturating_add(1);
        }
    }

    /// 一次连接 + 收事件循环。返回 Ok(()) = 对端正常关;Err = 网络/解析错。
    async fn connect_and_pump(&self) -> Result<(), String> {
        // SSH 模式:确保隧道活着,拿到本地 url;直连模式直接拿 base_url。
        let base = self.ensure_tunnel().await?;
        let url = self.cfg.ws_url_for(&base);
        let (mut ws, _resp) = tokio_tungstenite::connect_async(&url)
            .await
            .map_err(|e| format!("ws connect: {e}"))?;

        tracing::info!(endpoint = %self.cfg.id, "WS connected");

        // 25s 主动 ping 心跳,防中间代理踢
        let mut ping_iv = tokio::time::interval(Duration::from_secs(25));
        ping_iv.tick().await; // 立即消费第一拍,避免连上就 ping

        loop {
            tokio::select! {
                msg = ws.next() => {
                    match msg {
                        Some(Ok(WsMessage::Text(text))) => {
                            self.dispatch_event_text(&text);
                        }
                        Some(Ok(WsMessage::Binary(_))) => {
                            // 协议没定义 binary 帧,忽略
                        }
                        Some(Ok(WsMessage::Ping(p))) => {
                            let _ = ws.send(WsMessage::Pong(p)).await;
                        }
                        Some(Ok(WsMessage::Pong(_))) => {}
                        Some(Ok(WsMessage::Close(_))) | None => return Ok(()),
                        Some(Ok(WsMessage::Frame(_))) => {} // raw frame, low-level, 无视
                        Some(Err(e)) => return Err(format!("ws recv: {e}")),
                    }
                }
                _ = ping_iv.tick() => {
                    let pong_marker = json!({"type":"ping"}).to_string();
                    if let Err(e) = ws.send(WsMessage::Text(pong_marker)).await {
                        return Err(format!("ws ping send: {e}"));
                    }
                }
            }
        }
    }

    /// 把 WS 上来的一个事件(`.specops/specs/remote-protocol.md` §5.1 envelope)翻成 `CoreEvent`
    /// 灌进 core_tx,顺手更新 last_event_ts_ms 给重连补 history 用。
    fn dispatch_event_text(&self, text: &str) {
        let env: EventEnvelope = match serde_json::from_str(text) {
            Ok(e) => e,
            Err(e) => {
                tracing::warn!(error = %e, raw = %text, "WS event parse failed");
                return;
            }
        };
        // 控制帧的 ts 是墙钟心跳,不是业务事件游标;推进它会让旧 host 的
        // `from` 补拉越过所有历史事件,所以只记业务帧的 ts。
        if env.ts > 0 && !is_control_frame_type(&env.r#type) {
            let mut g = self.last_event_ts_ms.lock();
            if env.ts > *g {
                *g = env.ts;
            }
        }
        if env.seq.is_none()
            && !is_control_frame_type(&env.r#type)
            && !is_pty_frame(&env.r#type)
        {
            tracing::debug!(
                legacy_fallback = "remote_stream.without_seq",
                event_type = %env.r#type,
                "legacy host frame without seq; delivered without seq dedup"
            );
        }
        self.handle_envelope(env);
    }

    fn handle_envelope(&self, env: EventEnvelope) {
        // (1) kode.json/v1 控制帧(session_id=0)。必须在 session_id_map 的未知 sid
        // 过滤与语义 seq 过滤**之前**处理,否则 hello / heartbeat / missed 全被丢掉。
        if let Some(control) = classify_control_frame(&env) {
            if self.apply_control_frame(control) {
                self.schedule_resync();
            }
            return;
        }
        // (2) 语义序号去重:丢掉 seq <= snapshot_floor 的过期帧。
        // PTY 字节帧无 seq 且不消耗语义水位(热路径隔离);旧 host 的 seq=null 直接放行。
        if let Some(seq) = env.seq.filter(|_| !is_pty_frame(&env.r#type)) {
            if !self.stream_tracker.lock().should_deliver(seq) {
                tracing::debug!(
                    seq,
                    event_type = %env.r#type,
                    "stale seq frame dropped (already covered by snapshot)"
                );
                return;
            }
        }

        self.deliver_business_envelope(env);
    }

    /// 投递已通过控制帧/序号门控的业务事件(WS 实时流与 history 补拉共用)。
    fn deliver_business_envelope(&self, env: EventEnvelope) {
        // memory.pending 是 endpoint 级事件,不属于某个 session,bridge 用 session_id=0。
        // 这里直接注入 endpoint_id 后转成本地 bus 事件,由 state forwarder 发给 WebView。
        if env.r#type == "memory.pending" {
            let mut payload = env.payload.clone();
            payload["endpoint_id"] = serde_json::json!(self.cfg.id);
            let _ = self.core_tx.send(CoreEvent::BusEvent {
                id: 0,
                event_type: env.r#type.clone(),
                payload,
            });
            return;
        }

        // 把 server_id 翻译成本地 GUI session id。
        // 如果找不到映射(连接建立前的 "hello" 或未知 session 的事件),直接忽略。
        let local_id = match self.session_id_map.lock().get(&env.session_id).copied() {
            Some(id) => id,
            None => {
                tracing::warn!(
                    server_id = env.session_id,
                    event_type = %env.r#type,
                    "WS event for unknown session_id — dropped"
                );
                return;
            }
        };
        match env.r#type.as_str() {
            "pty_bytes" => {
                // payload: { bytes_b64: "..." }
                let Some(b64) = env.payload.get("bytes_b64").and_then(|v| v.as_str()) else {
                    return;
                };
                let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(b64.as_bytes())
                else {
                    tracing::warn!("pty_bytes invalid base64 ignored");
                    return;
                };
                let _ = self.core_tx.send(CoreEvent::PtyBytes {
                    id: local_id,
                    bytes,
                });
            }
            "session.exited" => {
                let code = env
                    .payload
                    .get("exit_code")
                    .and_then(|v| v.as_i64())
                    .map(|c| c as i32);
                let _ = self
                    .core_tx
                    .send(CoreEvent::PtyExited { id: local_id, code });
            }
            "meta" => {
                // payload: { model?, title?, tokens: {input,output,cached,total}?, context_pct?, cost_usd? }
                let model = env
                    .payload
                    .get("model")
                    .and_then(|v| v.as_str())
                    .map(String::from);
                let title = env
                    .payload
                    .get("title")
                    .and_then(|v| v.as_str())
                    .map(String::from);
                let (input_tokens, output_tokens, cached_tokens, total_tokens) =
                    if let Some(t) = env.payload.get("tokens") {
                        if t.is_object() {
                            (
                                t.get("input").and_then(|v| v.as_u64()),
                                t.get("output").and_then(|v| v.as_u64()),
                                t.get("cached").and_then(|v| v.as_u64()),
                                t.get("total").and_then(|v| v.as_u64()),
                            )
                        } else {
                            (
                                env.payload.get("input_tokens").and_then(|v| v.as_u64()),
                                env.payload.get("output_tokens").and_then(|v| v.as_u64()),
                                env.payload.get("cached_tokens").and_then(|v| v.as_u64()),
                                t.as_u64(),
                            )
                        }
                    } else {
                        (None, None, None, None)
                    };
                let context_pct = env
                    .payload
                    .get("context_pct")
                    .and_then(|v| v.as_f64())
                    .map(|f| f as f32);
                let cost_usd = env.payload.get("cost_usd").and_then(|v| v.as_f64());
                let tokens_reset = env
                    .payload
                    .get("tokens_reset")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                let session_uuid = env
                    .payload
                    .get("session_uuid")
                    .or_else(|| env.payload.get("session_id"))
                    .and_then(|v| v.as_str())
                    .map(String::from);
                let _ = self.core_tx.send(CoreEvent::JsonlMeta {
                    id: local_id,
                    model,
                    native_title: env.payload["native_title"] == true || env.payload["title_pinned"] == true,
                    title,
                    session_uuid,
                    tokens_reset,
                    tokens: total_tokens,
                    input_tokens,
                    output_tokens,
                    cached_tokens,
                    cost_usd,
                    context_pct,
                });
            }
            // 把远端 bus 事件透传给本地 BridgeBus:
            // spawn_attention_forwarder 已有这些 case 的处理逻辑,经 CoreEvent::BusEvent
            // → spawn_event_router → BridgeBus → forwarder → Tauri emit 全链路打通。
            //
            // 注意:payload 里的 `id` 字段(如 session.created 的 dto.id)是远端
            // server_id,前端 tab 用的是 local_id(spawn 返回值)。对 session.created
            // 必须替换 payload.id 成 local_id,否则前端会创建一个 server_id 的
            // 影子 tab,且 session-status 事件(local_id)永远匹配不上它。
            "session.created" => {
                let mut p = env.payload.clone();
                if let Some(id) = p.get_mut("id") {
                    *id = serde_json::json!(local_id);
                }
                let _ = self.core_tx.send(CoreEvent::BusEvent {
                    id: local_id,
                    event_type: env.r#type.clone(),
                    payload: p,
                });
            }
            "session.status"
            | "ask_user_question"
            | "ask_user_question_hint"
            | "plan_proposed"
            | "session.attention_cleared"
            | "session.mode_changed"
            | "session.focus_requested"
            | "session.turn_finished" => {
                let _ = self.core_tx.send(CoreEvent::BusEvent {
                    id: local_id,
                    event_type: env.r#type.clone(),
                    payload: env.payload.clone(),
                });
            }
            // connection.hello / message / tool_use 等协议层事件不需要转发到 GUI
            _ => {}
        }
    }

    /// 应用控制帧对水位的影响。返回 true = 需要异步重同步一次(仅 `stream.missed`)。
    fn apply_control_frame(&self, control: ControlFrame) -> bool {
        match control {
            ControlFrame::Hello {
                event_cursor: Some(seq),
            } => {
                // 每次握手都重新以服务端的 latest_seq 为基线:<= 该游标的事件
                // 已反映在连接快照里。旧 host 没有游标就不动 tracker。
                *self.stream_tracker.lock() = StreamTracker::new(seq);
                *self.resync_after_seq.lock() = None;
                tracing::debug!(endpoint = %self.cfg.id, event_cursor = seq, "hello rebased stream cursor");
                false
            }
            ControlFrame::Hello { event_cursor: None } => false,
            ControlFrame::Heartbeat(Some(hb)) => {
                // 只抬 last_seq(供 after_seq 补拉),不抬 snapshot_floor ——
                // 心跳不是快照,不该吞掉尚未收到的业务帧。
                let _ = self.stream_tracker.lock().heartbeat(hb.seq, hb.ts);
                false
            }
            ControlFrame::Heartbeat(None) => false, // seq 为 null:忽略
            ControlFrame::Missed {
                snapshot_seq,
                sessions,
            } => {
                // 先记下抬高 snapshot_floor 之前的已投递序号,让随后触发的
                // fetch_history_since 从 prev_seq 之后补拉 (prev_seq, snapshot_seq]
                // 区间里错过的 per-session 事件;实时 WS 侧仍以 snapshot_seq 为 floor
                // 丢弃延迟旧帧。
                let prev_seq = {
                    let mut tracker = self.stream_tracker.lock();
                    let prev = tracker.last_seq();
                    tracker.on_snapshot(snapshot_seq);
                    prev
                };
                {
                    let mut after = self.resync_after_seq.lock();
                    *after = Some(after.map_or(prev_seq, |existing| existing.min(prev_seq)));
                }
                // 服务端给的会话列表快照先回灌,随后 fetch_history_since 补事件。
                self.inject_snapshot_sessions(&sessions);
                tracing::warn!(
                    endpoint = %self.cfg.id,
                    prev_seq,
                    snapshot_seq,
                    "stream.missed: raising snapshot floor and scheduling resync"
                );
                true
            }
        }
    }

    /// `stream.missed` 附带的 live session 快照 → `session.created` bus 事件。
    /// dto.id 是 server_id,必须翻成 GUI 命名空间里的 local_id;未知 server 跳过。
    fn inject_snapshot_sessions(&self, sessions: &[Value]) {
        for dto in sessions {
            let Some(server_id) = dto.get("id").and_then(Value::as_u64) else {
                continue;
            };
            let local_id = self.session_id_map.lock().get(&server_id).copied();
            let Some(local_id) = local_id else {
                continue;
            };
            let mut payload = dto.clone();
            payload["id"] = json!(local_id);
            let _ = self.core_tx.send(CoreEvent::BusEvent {
                id: local_id,
                event_type: "session.created".into(),
                payload,
            });
        }
    }

    /// `stream.missed` 触发的异步重同步。不在 handle_envelope 里 await,
    /// 没有 Tokio reactor / 没有 `Arc<Self>` 时退化成标记,由 ws_loop 补拉。
    fn schedule_resync(&self) {
        {
            let mut in_flight = self.resync_in_flight.lock();
            if *in_flight {
                return;
            }
            *in_flight = true;
        }
        let Some(me) = self.self_weak.lock().upgrade() else {
            *self.resync_in_flight.lock() = false;
            *self.resync_pending.lock() = true;
            return;
        };
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            *self.resync_in_flight.lock() = false;
            *self.resync_pending.lock() = true;
            return;
        };
        handle.spawn(async move {
            let from_ms = *me.last_event_ts_ms.lock();
            if let Err(e) = me.fetch_history_since(from_ms).await {
                tracing::warn!(
                    endpoint = %me.cfg.id,
                    error = %e,
                    "stream.missed resync failed (will retry on reconnect)"
                );
                *me.resync_pending.lock() = true;
            }
            *me.resync_in_flight.lock() = false;
        });
    }

    /// 断线 / lag 之后补拉事件。新版 host 用 `after_seq`(tracker 的 last_seq)
    /// 精确定位错过的语义帧;响应没有 `latest_seq` / `cursor_seq` 时判为旧 host,
    /// 降级成只有 `from` 毫秒游标的请求。`events` 反序列化成共享 `EventEnvelope`
    /// 再走 handle_envelope,复用同一套 seq 去重 + CoreEvent 转换。
    async fn fetch_history_since(&self, from_ms: u64) -> Result<(), String> {
        // 先拷一份 server id 快照,避免注入事件时重入 session_id_map 锁。
        let server_ids: Vec<u64> = self.session_id_map.lock().keys().copied().collect();
        let resync_after = self.resync_after_seq.lock().take();
        let after_seq_num = resync_after.unwrap_or_else(|| self.stream_tracker.lock().last_seq());
        let after_seq = after_seq_num.to_string();
        let from = from_ms.to_string();
        let limit = "1000";
        let mut errors = Vec::new();
        let mut max_cursor_seq: u64 = 0;

        for id in server_ids {
            let path = format!("/api/v1/sessions/{id}/history");
            let response = match self
                .rest_get(
                    &path,
                    &[
                        ("from", from.as_str()),
                        ("after_seq", after_seq.as_str()),
                        ("limit", limit),
                    ],
                )
                .await
            {
                Ok(v) => v,
                Err(e) => {
                    // 旧 host 可能拒绝未知 query / 404 该 endpoint;降级到 from-only。
                    if e.status.is_some() {
                        tracing::debug!(
                            legacy_fallback = "remote_history.from_only",
                            endpoint = %self.cfg.id,
                            server_id = id,
                            error = %e,
                            "seq-aware history rejected; falling back to legacy from cursor"
                        );
                    }
                    match self
                        .rest_get(&path, &[("from", from.as_str()), ("limit", limit)])
                        .await
                    {
                        Ok(v) => v,
                        Err(e) => {
                            errors.push(format!("history for session {id}: {e}"));
                            continue;
                        }
                    }
                }
            };
            // 新 host 会带 latest_seq / cursor_seq;两者都没有 = 旧 host,
            // 它的 `after_seq` 无效,用 from-only 再取一次以免漏事件。
            let seq_aware =
                response.get("latest_seq").is_some() || response.get("cursor_seq").is_some();
            let response = if seq_aware {
                response
            } else {
                tracing::debug!(
                    legacy_fallback = "remote_history.from_only",
                    endpoint = %self.cfg.id,
                    server_id = id,
                    "host has no seq cursors; refetching history with legacy from cursor"
                );
                match self
                    .rest_get(&path, &[("from", from.as_str()), ("limit", limit)])
                    .await
                {
                    Ok(v) => v,
                    Err(e) => {
                        errors.push(format!("legacy history for session {id}: {e}"));
                        continue;
                    }
                }
            };
            let events = response
                .get("events")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let has_events = !events.is_empty();
            for raw in events {
                let env: EventEnvelope = match serde_json::from_value(raw) {
                    Ok(e) => e,
                    Err(e) => {
                        tracing::debug!(error = %e, "history event decode failed");
                        continue;
                    }
                };
                // 补拉不处理控制帧 —— 它们不属于 history,也避免重入 resync 死循环。
                if classify_control_frame(&env).is_some() {
                    continue;
                }
                if seq_aware {
                    // seq 补拉模式:只过滤 <= after_seq_num 的已投递事件,允许
                    // (after_seq_num, snapshot_seq] 区间里因 lag 错过的事件补回。
                    if let Some(seq) = env.seq.filter(|_| !is_pty_frame(&env.r#type)) {
                        if seq <= after_seq_num {
                            continue;
                        }
                        max_cursor_seq = max_cursor_seq.max(seq);
                    }
                } else if env.ts > 0 && env.ts < from_ms {
                    continue; // 旧 host 去重:早于当前毫秒游标的帧已投递过
                }
                if env.ts > 0 {
                    let mut g = self.last_event_ts_ms.lock();
                    if env.ts > *g {
                        *g = env.ts;
                    }
                }
                self.deliver_business_envelope(env);
            }
            if seq_aware && has_events {
                if let Some(cursor) = response.get("cursor_seq").and_then(Value::as_u64) {
                    max_cursor_seq = max_cursor_seq.max(cursor);
                }
            }
        }

        // 所有会话补拉完成后再统一抬高 snapshot_floor,避免会话 A 的高序号
        // 在循环中途把会话 B 较低序号的补拉事件误杀。
        if max_cursor_seq > 0 {
            self.stream_tracker.lock().on_snapshot(max_cursor_seq);
        }

        if errors.is_empty() {
            Ok(())
        } else {
            if let Some(prev) = resync_after {
                let mut after = self.resync_after_seq.lock();
                *after = Some(after.map_or(prev, |existing| existing.min(prev)));
            }
            Err(errors.join("; "))
        }
    }
}

impl Drop for RemoteTransport {
    fn drop(&mut self) {
        if let Some(h) = self.ws_task.lock().take() {
            h.abort();
        }
    }
}

/// `kode.json/v1` 控制帧类型:session_id=0,不属于任何 session,必须先于
/// `session_id_map` 的未知 sid 过滤处理。
fn is_control_frame_type(typ: &str) -> bool {
    typ == CONNECTION_HELLO_EVENT || typ == STREAM_HEARTBEAT_EVENT || typ == STREAM_MISSED_EVENT
}

/// PTY 字节帧不占语义 seq,也不进 history(§5.3)。
fn is_pty_frame(typ: &str) -> bool {
    typ == "pty_bytes" || typ == "shell.pty_bytes"
}

/// 控制帧解析结果(纯函数,便于单测)。
#[derive(Debug, Clone, PartialEq, Eq)]
enum ControlFrame {
    Hello {
        event_cursor: Option<u64>,
    },
    /// None = seq 为 null(旧 host / 无效心跳),忽略水位更新。
    Heartbeat(Option<HeartbeatPayload>),
    Missed {
        snapshot_seq: u64,
        sessions: Vec<Value>,
    },
}

fn classify_control_frame(env: &EventEnvelope) -> Option<ControlFrame> {
    let typ = env.r#type.as_str();
    if !is_control_frame_type(typ) {
        return None;
    }
    match typ {
        t if t == CONNECTION_HELLO_EVENT => Some(ControlFrame::Hello {
            event_cursor: hello_cursor(&env.payload, env.seq),
        }),
        t if t == STREAM_HEARTBEAT_EVENT => {
            // 新版 payload 用共享 HeartbeatPayload;旧版只有外层 env.seq。
            let hb = serde_json::from_value::<HeartbeatPayload>(env.payload.clone())
                .ok()
                .or_else(|| {
                    env.seq.map(|seq| HeartbeatPayload {
                        seq,
                        ts: env
                            .payload
                            .get("ts")
                            .and_then(Value::as_u64)
                            .unwrap_or(env.ts),
                    })
                });
            Some(ControlFrame::Heartbeat(hb))
        }
        t if t == STREAM_MISSED_EVENT => {
            let missed: Option<MissedPayload> = serde_json::from_value(env.payload.clone()).ok();
            let snapshot_seq = missed
                .as_ref()
                .map(|m| m.snapshot_seq)
                .or_else(|| env.payload.get("snapshot_seq").and_then(Value::as_u64))
                .or(env.seq)?;
            let sessions = missed
                .as_ref()
                .and_then(|m| m.snapshot.as_ref())
                .and_then(|s| s.get("sessions"))
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            Some(ControlFrame::Missed {
                snapshot_seq,
                sessions,
            })
        }
        _ => None,
    }
}

/// hello 水位:canonical `event_cursor` ?? 旧版 `event_seq` ?? 外层 `seq`。
fn hello_cursor(payload: &Value, env_seq: Option<u64>) -> Option<u64> {
    serde_json::from_value::<ProtocolHello>(payload.clone())
        .ok()
        .map(|h| h.event_cursor)
        .filter(|c| *c > 0)
        .or_else(|| payload.get("event_cursor").and_then(Value::as_u64))
        .or_else(|| payload.get("event_seq").and_then(Value::as_u64))
        .or(env_seq)
}

#[async_trait]
impl SessionTransport for RemoteTransport {
    fn endpoint_id(&self) -> EndpointId {
        EndpointId::Remote {
            id: self.cfg.id.clone(),
        }
    }

    async fn spawn(&self, spec: SpawnSpec) -> Result<SpawnedSession, TransportError> {
        let _deployment = self.deployment.try_read().map_err(|_| {
            TransportError::BadRequest("This SSH backend is being upgraded. Retry when the upgrade finishes.".into())
        })?;
        // 第一次调 spawn 才启 WS — 避免没用到远端时占资源。
        // 这里需要一个 Arc<Self> 引用,但 trait 方法只有 &self;改成在外部由
        // ensure_ws_started 包装(下面的 with_arc 模式需要 caller 持 Arc)。
        // 简化:trait 不直接访问 ensure_ws_started,改由 commands.rs 在注册 transport
        // 时,调用 RemoteTransport::start_ws_if_needed(&Arc::clone(...))。
        // 但当前 Phase 11.3 范围:WS 在 transport 构造后由调用方主动调一次
        // start_background_tasks(&Arc<Self>),见集成测试用例。
        //
        // Phase 11.7:SSH 模式下这里(首次 spawn)会触发隧道懒加载。
        let base = self
            .ensure_tunnel()
            .await
            .map_err(|e| TransportError::Internal(format!("ssh tunnel: {e}")))?;
        let url = RemoteConfig::rest_url_for(&base, "/api/v1/sessions");
        let mut body = serde_json::Map::new();
        // The remote GUI currently renders a terminal. Do not silently create
        // an ACP connection whose input contract it cannot own.
        body.insert("transport".into(), Value::String("pty".into()));
        if spec.resume_session_uuid.is_none() {
            if let Some(owner) = self.require_agent_authority_at(&base).await.map_err(TransportError::BadRequest)? {
                body.insert("agent_authority_node_id".into(), Value::String(owner));
            }
        }
        body.insert(
            "backend_key".into(),
            Value::String(spec.backend_key.clone()),
        );
        body.insert(
            "cols".into(),
            Value::Number(serde_json::Number::from(spec.cols)),
        );
        body.insert(
            "rows".into(),
            Value::Number(serde_json::Number::from(spec.rows)),
        );
        if let Some(c) = spec.cwd.as_ref() {
            body.insert(
                "cwd".into(),
                Value::String(c.to_string_lossy().into_owned()),
            );
        }
        if let Some(rule) = &spec.naming_prompt {
            body.insert("naming_prompt".into(), Value::String(rule.clone()));
            body.insert("transport".into(), Value::String("pty".into()));
        }
        if let Some(s) = spec.resume_session_uuid.as_ref() {
            body.insert("resume_session_uuid".into(), Value::String(s.clone()));
        }
        if let Some(s) = spec.permission_mode.as_ref() {
            body.insert("permission_mode".into(), Value::String(s.clone()));
        }
        if let Some(s) = spec.model.as_ref() {
            body.insert("model".into(), Value::String(s.clone()));
        }
        if let Some(dark) = spec.terminal_dark {
            body.insert(
                "term_theme".into(),
                Value::String(if dark { "dark" } else { "light" }.into()),
            );
        }

        let resp = self
            .http
            .post(&url)
            .bearer_auth(&self.cfg.token)
            .json(&Value::Object(body))
            .send()
            .await
            .map_err(|e| TransportError::Internal(format!("POST /sessions: {e}")))?;

        let status = resp.status();
        if !status.is_success() {
            let detail = resp.text().await.unwrap_or_default();
            return Err(map_status_error(status, detail));
        }

        let dto: Value = resp
            .json()
            .await
            .map_err(|e| TransportError::Internal(format!("decode session DTO: {e}")))?;

        let server_id = dto
            .get("id")
            .and_then(|v| v.as_u64())
            .ok_or_else(|| TransportError::Internal("missing id in spawn response".into()))?;
        let backend_key = dto
            .get("backend_key")
            .and_then(|v| v.as_str())
            .unwrap_or(&spec.backend_key)
            .to_string();
        let model = dto
            .get("model")
            .and_then(|v| v.as_str())
            .unwrap_or("auto")
            .to_string();
        let title = dto
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or("remote tab")
            .to_string();
        let session_uuid = dto
            .get("session_uuid")
            .and_then(|v| v.as_str())
            .map(String::from);
        let cwd = dto
            .get("cwd")
            .and_then(|v| v.as_str())
            .map(String::from)
            .or_else(|| spec.cwd.as_ref().map(|p| p.to_string_lossy().into_owned()))
            .unwrap_or_default();

        // 分配一个本地 GUI 命名空间唯一 id,避免与本地 PTY session id 碰撞。
        // server_id 只在 REST URL 里用;WS 事件里的 session_id 也是 server_id,
        // 需要经 session_id_map 翻译成 local_id 再传给 CoreEvent。
        let local_id = (self.id_alloc)();
        {
            let mut sm = self.session_id_map.lock();
            let mut rm = self.server_id_map.lock();
            sm.insert(server_id, local_id);
            rm.insert(local_id, server_id);
        }

        // SSH 懒加载:首次 spawn 成功后才拉起 WS 后台任务(直连模式注册时已起,
        // ensure_ws_started 内部幂等,这里再调一次也无害)。这样没用到远端的
        // SSH endpoint 不会在 GUI 启动时就建隧道 + 连 WS。
        self.ensure_ws_lazy();

        Ok(SpawnedSession {
            id: local_id,
            backend_key,
            model,
            title,
            session_uuid,
            cwd,
        })
    }

    async fn write_input(&self, id: SessionId, bytes: &[u8]) -> Result<(), TransportError> {
        let server_id = self.server_id_for(id).ok_or(TransportError::NotFound(id))?;
        let base = self
            .ensure_tunnel()
            .await
            .map_err(|e| TransportError::Internal(format!("ssh tunnel: {e}")))?;
        let url = RemoteConfig::rest_url_for(&base, &format!("/api/v1/sessions/{server_id}/input"));
        let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
        let resp = self
            .http
            .post(&url)
            .bearer_auth(&self.cfg.token)
            .json(&json!({ "bytes_b64": b64 }))
            .send()
            .await
            .map_err(|e| TransportError::Internal(format!("POST /input: {e}")))?;
        let status = resp.status();
        if !status.is_success() {
            let detail = resp.text().await.unwrap_or_default();
            return Err(map_status_error(status, detail));
        }
        Ok(())
    }

    async fn resize(&self, id: SessionId, cols: u16, rows: u16) -> Result<(), TransportError> {
        let server_id = self.server_id_for(id).ok_or(TransportError::NotFound(id))?;
        let base = self
            .ensure_tunnel()
            .await
            .map_err(|e| TransportError::Internal(format!("ssh tunnel: {e}")))?;
        let url =
            RemoteConfig::rest_url_for(&base, &format!("/api/v1/sessions/{server_id}/resize"));
        let resp = self
            .http
            .post(&url)
            .bearer_auth(&self.cfg.token)
            .json(&json!({ "cols": cols, "rows": rows }))
            .send()
            .await
            .map_err(|e| TransportError::Internal(format!("POST /resize: {e}")))?;
        let status = resp.status();
        if !status.is_success() {
            let detail = resp.text().await.unwrap_or_default();
            return Err(map_status_error(status, detail));
        }
        Ok(())
    }

    async fn kill(&self, id: SessionId) -> Result<(), TransportError> {
        let server_id = match self.server_id_for(id) {
            Some(sid) => sid,
            // 已被清理(或从未注册) — 视为幂等成功,与 404 语义一致
            None => return Ok(()),
        };
        // 只清 server_id_map(local→server,仅供出站 REST 用)。
        // **不**清 session_id_map(server→local):DELETE 触发的 server 端
        // `session.exited` 事件随后会经 WS 回来,handle_envelope 仍需用它把
        // server_id 翻成 local_id 转发 PtyExited;提前删会让退出事件被丢弃
        // (前端 tab 卡在"运行中")。exited 后该 session 不再产事件,留个
        // 映射条目无害;真正的清理交给将来的 exited 处理或 transport drop。
        self.server_id_map.lock().remove(&id);
        // SSH 模式:隧道若起不来(远端已挂 / GUI 退出途中),kill 视为幂等成功 —
        // 本地映射已清,远端 session 随 server 一起没,不必硬连。
        let base = match self.ensure_tunnel().await {
            Ok(b) => b,
            Err(e) => {
                tracing::debug!(error = %e, "kill: tunnel unavailable, treating as idempotent success");
                return Ok(());
            }
        };
        let url = RemoteConfig::rest_url_for(&base, &format!("/api/v1/sessions/{server_id}"));
        let resp = self
            .http
            .delete(&url)
            .bearer_auth(&self.cfg.token)
            .send()
            .await
            .map_err(|e| TransportError::Internal(format!("DELETE /sessions: {e}")))?;
        let status = resp.status();
        if !status.is_success() && status.as_u16() != 404 {
            // 404 视为幂等成功(已被别的 client 杀掉),与 LocalTransport 行为一致
            let detail = resp.text().await.unwrap_or_default();
            return Err(map_status_error(status, detail));
        }
        Ok(())
    }
}

/// 把 HTTP 状态码翻成 TransportError。详细 detail(JSON `error` / `detail` 字段)
/// 不深解,直接附在错误字符串里 — 给 log 用。
fn map_status_error(status: reqwest::StatusCode, body: String) -> TransportError {
    match status.as_u16() {
        400 => TransportError::BadRequest(body),
        401 | 403 => TransportError::Internal(format!("auth failed ({}): {}", status, body)),
        404 => TransportError::Internal(format!("not found: {}", body)),
        _ => TransportError::Internal(format!("http {}: {}", status, body)),
    }
}

/// 启动 WS 后台任务(直连模式用)。**必须在 `Arc::new(RemoteTransport::new(...))`
/// 之后立刻调一次**;否则 spawn 出 session 后,远端推 pty_bytes 没人接收 →
/// 前端看不到任何输出。
///
/// 单独抽这个函数(而不是放进 `new`)是因为 trait 方法 `&self` 拿不到 `Arc<Self>`,
/// 只能由调用方在持有 Arc 的位置启动后台任务。
///
/// 顺手记录 `self_weak`,供 SSH 懒加载模式下从 `spawn(&self)` 里拉起 WS。
pub fn start_background_tasks(transport: &Arc<RemoteTransport>) {
    *transport.self_weak.lock() = Arc::downgrade(transport);
    transport.ensure_ws_started();
}

/// **SSH 懒加载模式专用**:只记录 `self_weak`,**不**起 WS / 隧道。
/// WS 推迟到首次 `spawn` 成功后由 `ensure_ws_lazy` 拉起。
pub fn register_self_weak(transport: &Arc<RemoteTransport>) {
    *transport.self_weak.lock() = Arc::downgrade(transport);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ws_url_substitutes_scheme_and_appends_token() {
        let cfg = RemoteConfig {
            id: "x".into(),
            base_url: "http://127.0.0.1:9870".into(),
            token: "abc".into(),
            reconnect_backoff_secs: vec![],
            node: None,
        };
        assert_eq!(
            cfg.ws_url_for(&cfg.base_url),
            "ws://127.0.0.1:9870/ws?token=abc"
        );

        let cfg2 = RemoteConfig {
            id: "x".into(),
            base_url: "https://dev.tail.ts.net/".into(),
            token: "xyz".into(),
            reconnect_backoff_secs: vec![],
            node: None,
        };
        assert_eq!(
            cfg2.ws_url_for(&cfg2.base_url),
            "wss://dev.tail.ts.net/ws?token=xyz"
        );
    }

    #[test]
    fn ws_url_url_encodes_token_special_chars() {
        let cfg = RemoteConfig {
            id: "x".into(),
            base_url: "http://h:1".into(),
            // token 含 + / = 这种 base64 里常见的字符,原样塞 query 是错的
            token: "a+b/c=".into(),
            reconnect_backoff_secs: vec![],
            node: None,
        };
        let u = cfg.ws_url_for(&cfg.base_url);
        assert!(u.contains("token=a%2Bb%2Fc%3D"), "got {u}");
    }

    #[test]
    fn node_proxy_mode_rewrites_rest_and_ws_urls() {
        let cfg = RemoteConfig {
            id: "dev-box".into(),
            base_url: "http://127.0.0.1:47870".into(),
            token: "local-admin".into(),
            reconnect_backoff_secs: vec![],
            node: Some("dev-box".into()),
        };
        let base = crate::hosts_client::node_base("dev-box");
        assert_eq!(
            RemoteConfig::rest_url_for(&base, "/api/v1/fs/list"),
            format!("{base}/fs/list")
        );
        assert_eq!(
            RemoteConfig::rest_url_for(&base, "/api/v1/sessions/7/input"),
            format!("{base}/sessions/7/input")
        );
        assert_eq!(cfg.ws_url_for(&base), format!("{base}/ws?token=local-admin"));
    }

    #[test]
    fn rest_url_strips_trailing_slash() {
        assert_eq!(
            RemoteConfig::rest_url_for("http://h:1/", "/api/v1/sessions"),
            "http://h:1/api/v1/sessions"
        );
    }

    #[test]
    fn backoff_default_when_empty() {
        let cfg = RemoteConfig {
            id: "x".into(),
            base_url: "http://h:1".into(),
            token: "t".into(),
            reconnect_backoff_secs: vec![],
            node: None,
        };
        assert_eq!(cfg.backoff_secs(), vec![1, 2, 5, 10, 30]);
    }

    #[test]
    fn map_status_error_routes_correctly() {
        use reqwest::StatusCode;
        let bad = map_status_error(StatusCode::BAD_REQUEST, "x".into());
        assert!(matches!(bad, TransportError::BadRequest(_)));
        let unauth = map_status_error(StatusCode::UNAUTHORIZED, "x".into());
        assert!(matches!(unauth, TransportError::Internal(_)));
        let other = map_status_error(StatusCode::INTERNAL_SERVER_ERROR, "x".into());
        assert!(matches!(other, TransportError::Internal(_)));
    }

    #[tokio::test]
    async fn spawn_against_unreachable_endpoint_returns_internal_error() {
        let cfg = RemoteConfig {
            id: "ghost".into(),
            // 用 IANA reserved + reserved port,99% 概率 connection refused
            base_url: "http://127.0.0.1:1".into(),
            token: "t".into(),
            reconnect_backoff_secs: vec![1],
            node: None,
        };
        let (tx, _rx) = mpsc::unbounded_channel();
        use std::sync::atomic::{AtomicU64, Ordering};
        let counter = Arc::new(AtomicU64::new(1));
        let alloc = Arc::new(move || counter.fetch_add(1, Ordering::Relaxed));
        let t = RemoteTransport::new(cfg, tx, alloc);
        let err = t
            .spawn(SpawnSpec {
                naming_prompt: None,
                backend_key: "echo".into(),
                cols: 80,
                rows: 24,
                cwd: None,
                resume_session_uuid: None,
                permission_mode: None,
                model: None,
                memory_context: None,
                system_prompt: None,
                terminal_dark: None,
            })
            .await
            .expect_err("should fail");
        assert!(matches!(err, TransportError::Internal(_)));
    }

    #[test]
    fn endpoint_id_reflects_config_id() {
        let cfg = RemoteConfig {
            id: "myhost".into(),
            base_url: "http://h:1".into(),
            token: "t".into(),
            reconnect_backoff_secs: vec![],
            node: None,
        };
        let (tx, _rx) = mpsc::unbounded_channel();
        use std::sync::atomic::{AtomicU64, Ordering};
        let counter = Arc::new(AtomicU64::new(1));
        let alloc = Arc::new(move || counter.fetch_add(1, Ordering::Relaxed));
        let t = RemoteTransport::new(cfg, tx, alloc);
        assert_eq!(
            t.endpoint_id(),
            EndpointId::Remote {
                id: "myhost".into()
            }
        );
    }

    // ---- kode.json/v1 wire:共享 EventEnvelope + 控制帧 + seq 补拉闭环 ----

    fn frame(typ: &str, session_id: u64, ts: u64, seq: Option<u64>, payload: Value) -> Value {
        let mut v = json!({
            "session_id": session_id,
            "ts": ts,
            "type": typ,
            "payload": payload,
        });
        if let Some(s) = seq {
            v["seq"] = json!(s);
        }
        v
    }

    /// 不设 self_weak:模拟 ws_loop 之外的同步调用,重同步退化成标记。
    fn test_transport(base_url: &str) -> (RemoteTransport, mpsc::UnboundedReceiver<CoreEvent>) {
        let cfg = RemoteConfig {
            id: "unit".into(),
            base_url: base_url.into(),
            token: "t".into(),
            reconnect_backoff_secs: vec![1],
            node: None,
        };
        let (tx, rx) = mpsc::unbounded_channel();
        let t = RemoteTransport::new(cfg, tx, Arc::new(|| 42u64));
        // 模拟 spawn 成功后的 server_id → local_id 映射
        t.session_id_map.lock().insert(7, 42);
        (t, rx)
    }

    fn dispatch(t: &RemoteTransport, v: Value) {
        t.dispatch_event_text(&v.to_string());
    }

    fn drain(rx: &mut mpsc::UnboundedReceiver<CoreEvent>) -> Vec<CoreEvent> {
        let mut out = Vec::new();
        while let Ok(ev) = rx.try_recv() {
            out.push(ev);
        }
        out
    }

    struct HistoryServer {
        base: String,
        queries: Arc<std::sync::Mutex<Vec<String>>>,
    }

    impl HistoryServer {
        fn queries(&self) -> Vec<String> {
            self.queries.lock().unwrap().clone()
        }
    }

    /// 极简本地 HTTP server:所有请求返回同一个 JSON body,记录 request line。
    async fn start_history_server(body: Value) -> HistoryServer {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let queries = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let q = queries.clone();
        let body = serde_json::to_string(&body).unwrap();
        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let q = q.clone();
                let body = body.clone();
                tokio::spawn(async move {
                    let mut buf = [0u8; 8192];
                    let n = socket.read(&mut buf).await.unwrap_or(0);
                    let request = String::from_utf8_lossy(&buf[..n]);
                    if let Some(line) = request.lines().next() {
                        q.lock().unwrap().push(line.to_string());
                    }
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = socket.write_all(resp.as_bytes()).await;
                });
            }
        });
        HistoryServer {
            base: format!("http://{addr}"),
            queries,
        }
    }

    #[test]
    fn shared_event_envelope_parses_seq_fields_and_legacy_json() {
        let env: EventEnvelope = serde_json::from_value(json!({
            "protocol_version": "v1",
            "schema_version": 2,
            "seq": 42,
            "session_id": 7,
            "ts": 1000,
            "type": "meta",
            "upstream_seq": 9,
            "node_id": "node-a",
            "payload": {"title": "x"},
            "future_extension": {"nested": true},
        }))
        .unwrap();
        assert_eq!(env.protocol_version, "v1"); // 具体类型,不是 Option
        assert_eq!(env.schema_version, 2);
        assert_eq!(env.seq, Some(42));
        assert_eq!(env.upstream_seq, Some(9));
        assert_eq!(env.node_id.as_deref(), Some("node-a"));
        assert_eq!(env.r#type, "meta");
        assert_eq!(env.to_stream_envelope().upstream_seq, Some(9));

        // 旧 host:没有 seq / upstream_seq / node_id / protocol_version / schema_version
        let legacy: EventEnvelope = serde_json::from_value(json!({
            "session_id": 7,
            "ts": 1,
            "type": "pty_bytes",
            "payload": {"bytes_b64": ""},
        }))
        .unwrap();
        assert_eq!(legacy.protocol_version, "v1");
        assert_eq!(legacy.schema_version, 1);
        assert_eq!(legacy.seq, None);
        assert_eq!(legacy.upstream_seq, None);
        assert_eq!(legacy.node_id, None);
        assert_eq!(legacy.to_stream_envelope().seq, 0); // PTY 不占语义 seq
    }

    #[test]
    fn classify_control_frame_distinguishes_hello_heartbeat_missed() {
        let parse = |v: Value| -> EventEnvelope { serde_json::from_value(v).unwrap() };
        let hello = parse(frame(
            "connection.hello",
            0,
            10,
            Some(12),
            json!({"event_cursor": 12, "event_seq": 10, "protocol_version": 1}),
        ));
        assert_eq!(
            classify_control_frame(&hello),
            Some(ControlFrame::Hello {
                event_cursor: Some(12)
            })
        );
        let legacy_hello = parse(frame(
            "connection.hello",
            0,
            10,
            None,
            json!({"event_seq": 5, "protocol_generation": 1}),
        ));
        assert_eq!(
            classify_control_frame(&legacy_hello),
            Some(ControlFrame::Hello {
                event_cursor: Some(5)
            })
        );
        let hb = parse(frame(
            STREAM_HEARTBEAT_EVENT,
            0,
            20,
            Some(20),
            json!({"seq": 20, "ts": 20}),
        ));
        assert_eq!(
            classify_control_frame(&hb),
            Some(ControlFrame::Heartbeat(Some(HeartbeatPayload {
                seq: 20,
                ts: 20
            })))
        );
        let null_seq_hb = parse(frame(STREAM_HEARTBEAT_EVENT, 0, 20, None, json!({})));
        assert_eq!(
            classify_control_frame(&null_seq_hb),
            Some(ControlFrame::Heartbeat(None))
        );
        let missed = parse(frame(
            STREAM_MISSED_EVENT,
            0,
            30,
            Some(30),
            json!({
                "missed_count": 3,
                "snapshot_seq": 30,
                "reason": "broadcast_lagged",
                "snapshot": {"sessions": [{"id": 7, "title": "snapshot"}]},
            }),
        ));
        match classify_control_frame(&missed) {
            Some(ControlFrame::Missed {
                snapshot_seq,
                sessions,
            }) => {
                assert_eq!(snapshot_seq, 30);
                assert_eq!(sessions.len(), 1);
                assert_eq!(sessions[0]["id"], 7);
            }
            other => panic!("unexpected control frame: {other:?}"),
        }
        let business = parse(frame("meta", 7, 40, Some(31), json!({})));
        assert_eq!(classify_control_frame(&business), None);
    }

    #[test]
    fn control_frames_rebase_watermark_and_filter_stale_frames() {
        let (t, mut rx) = test_transport("http://127.0.0.1:1");
        dispatch(
            &t,
            frame(
                "connection.hello",
                0,
                1,
                Some(10),
                json!({"event_cursor": 10, "event_seq": 10}),
            ),
        );
        assert_eq!(t.stream_tracker.lock().last_seq(), 10);
        assert!(drain(&mut rx).is_empty()); // 控制帧不进 core_tx

        dispatch(
            &t,
            frame("meta", 7, 1000, Some(10), json!({"title": "stale"})),
        );
        assert!(drain(&mut rx).is_empty(), "seq <= floor must be dropped");
        dispatch(
            &t,
            frame("meta", 7, 1000, Some(11), json!({"title": "fresh"})),
        );
        assert_eq!(t.stream_tracker.lock().last_seq(), 11);
        assert_eq!(drain(&mut rx).len(), 1);

        // heartbeat 抬 last_seq,但不抬 snapshot_floor,也不动毫秒游标
        dispatch(
            &t,
            frame(
                STREAM_HEARTBEAT_EVENT,
                0,
                999999,
                Some(20),
                json!({"seq": 20, "ts": 999999}),
            ),
        );
        assert_eq!(t.stream_tracker.lock().last_seq(), 20);
        assert_eq!(*t.last_event_ts_ms.lock(), 1000);

        // stream.missed:抬 floor、回灌 session 快照、请求重同步(无 weak → 标记)
        dispatch(
            &t,
            frame(
                STREAM_MISSED_EVENT,
                0,
                9999999,
                Some(30),
                json!({
                    "missed_count": 2,
                    "snapshot_seq": 30,
                    "reason": "broadcast_lagged",
                    "snapshot": {"sessions": [{"id": 7, "title": "snapshot"}]},
                }),
            ),
        );
        assert_eq!(t.stream_tracker.lock().last_seq(), 30);
        assert!(*t.resync_pending.lock());
        let snapshot_events = drain(&mut rx);
        assert_eq!(snapshot_events.len(), 1);
        match &snapshot_events[0] {
            CoreEvent::BusEvent {
                id,
                event_type,
                payload,
            } => {
                assert_eq!(*id, 42);
                assert_eq!(event_type, "session.created");
                assert_eq!(payload["id"], 42); // server_id 已翻成 local_id
            }
            other => panic!("unexpected event: {other:?}"),
        }

        dispatch(
            &t,
            frame("meta", 7, 1001, Some(29), json!({"title": "old"})),
        );
        assert!(
            drain(&mut rx).is_empty(),
            "post-snapshot stale seq must be dropped"
        );
        dispatch(
            &t,
            frame("meta", 7, 1002, Some(31), json!({"title": "new"})),
        );
        assert_eq!(drain(&mut rx).len(), 1);

        // PTY 字节热路径:无 seq 放行,即便带上伪造 seq 也不消耗语义水位
        let b64 = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, b"ok");
        dispatch(
            &t,
            frame("pty_bytes", 7, 1003, None, json!({"bytes_b64": b64})),
        );
        dispatch(
            &t,
            frame("pty_bytes", 7, 1004, Some(1), json!({"bytes_b64": b64})),
        );
        assert_eq!(t.stream_tracker.lock().last_seq(), 31);
        let pty = drain(&mut rx);
        assert_eq!(pty.len(), 2);
        assert!(matches!(pty[0], CoreEvent::PtyBytes { id: 42, .. }));
        assert_eq!(*t.last_event_ts_ms.lock(), 1004);
    }

    #[tokio::test]
    async fn fetch_history_since_uses_after_seq_and_dedupes_replayed_events() {
        let env = frame("meta", 7, 2000, Some(31), json!({"title": "backfilled"}));
        let server = start_history_server(json!({
            "events": [env],
            "next_from": 2001,
            "latest_seq": 31,
            "cursor_seq": 31,
        }))
        .await;
        let (t, mut rx) = test_transport(&server.base);
        dispatch(
            &t,
            frame(
                "connection.hello",
                0,
                100,
                Some(10),
                json!({"event_cursor": 10}),
            ),
        );
        t.fetch_history_since(1500)
            .await
            .expect("seq-aware backfill ok");
        let q = server.queries();
        assert_eq!(q.len(), 1, "seq-aware host needs no fallback: {q:?}");
        assert!(q[0].contains("after_seq=10"), "got {q:?}");
        assert!(q[0].contains("from=1500"), "got {q:?}");
        assert!(q[0].contains("limit=1000"), "got {q:?}");
        let events = drain(&mut rx);
        assert_eq!(events.len(), 1);
        assert!(matches!(
            &events[0],
            CoreEvent::JsonlMeta { id: 42, title: Some(title), .. }
                if title == "backfilled"
        ));
        assert_eq!(t.stream_tracker.lock().last_seq(), 31);
        assert_eq!(*t.last_event_ts_ms.lock(), 2000);

        // 同一批 history 再补一次:seq 31 <= snapshot_floor → 不重复投递
        t.fetch_history_since(2000)
            .await
            .expect("idempotent backfill ok");
        assert!(drain(&mut rx).is_empty(), "replayed seq must be deduped");
    }

    #[tokio::test]
    async fn fetch_history_since_falls_back_to_from_on_legacy_host() {
        let legacy_env = frame("session.status", 7, 800, None, json!({"status": "idle"}));
        let server = start_history_server(json!({
            "events": [legacy_env],
            "next_from": 801,
        }))
        .await;
        let (t, mut rx) = test_transport(&server.base);
        dispatch(
            &t,
            frame("connection.hello", 0, 100, None, json!({"event_seq": 10})),
        );
        assert_eq!(t.stream_tracker.lock().last_seq(), 10);
        t.fetch_history_since(500)
            .await
            .expect("legacy backfill ok");
        let q = server.queries();
        assert_eq!(
            q.len(),
            2,
            "legacy host should be re-queried with from-only: {q:?}"
        );
        assert!(q[0].contains("after_seq=10"), "got {q:?}");
        assert!(!q[1].contains("after_seq"), "got {q:?}");
        assert!(q[1].contains("from=500"), "got {q:?}");
        let events = drain(&mut rx);
        assert_eq!(events.len(), 1, "events must not be injected twice");
        assert!(matches!(
            &events[0],
            CoreEvent::BusEvent { event_type, .. } if event_type == "session.status"
        ));
        assert_eq!(t.stream_tracker.lock().last_seq(), 10); // 旧 host 不消耗语义 seq
        assert_eq!(*t.last_event_ts_ms.lock(), 800);
    }

    #[tokio::test]
    async fn fetch_history_since_reports_rest_errors() {
        let (t, _rx) = test_transport("http://127.0.0.1:1");
        let err = t
            .fetch_history_since(0)
            .await
            .expect_err("unreachable endpoint");
        assert!(err.contains("history for session 7"), "got {err}");
    }

    #[tokio::test]
    async fn stream_missed_schedules_fetch_history_since() {
        use std::time::Duration;
        // 既有落在 (prev_seq=10, snapshot_seq=40] 区间里被 lag 吞掉的事件(seq=25),
        // 也有 snapshot 之后的事件(seq=41),两者都必须被补拉找回。
        let server = start_history_server(json!({
            "events": [
                frame("meta", 7, 2900, Some(25), json!({"title": "missed-during-lag"})),
                frame("meta", 7, 3000, Some(41), json!({"title": "resynced"})),
            ],
            "next_from": 3001,
            "latest_seq": 41,
            "cursor_seq": 41,
        }))
        .await;
        let (t, mut rx) = test_transport(&server.base);
        let t = Arc::new(t);
        register_self_weak(&t); // 允许 schedule_resync 拿 Arc<Self> 并 spawn
        assert!(!*t.resync_pending.lock());
        dispatch(
            &t,
            frame("connection.hello", 0, 1000, None, json!({"event_seq": 10})),
        );
        dispatch(
            &t,
            frame(
                STREAM_MISSED_EVENT,
                0,
                2999,
                Some(40),
                json!({"missed_count": 1, "snapshot_seq": 40, "reason": "broadcast_lagged"}),
            ),
        );
        for _ in 0..40 {
            if !server.queries().is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        let q = server.queries();
        assert_eq!(q.len(), 1, "resync should trigger one history fetch: {q:?}");
        assert!(
            q[0].contains("after_seq=10"),
            "resync must query from pre-missed seq=10, not snapshot_seq=40: {q:?}"
        );
        let mut received = Vec::new();
        for _ in 0..40 {
            received.extend(drain(&mut rx));
            if received.len() >= 2 && !*t.resync_in_flight.lock() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert_eq!(
            received.len(),
            2,
            "resync must recover both missed (seq=25) and newer (seq=41) events: {received:?}"
        );
        assert_eq!(t.stream_tracker.lock().last_seq(), 41);
        assert!(!*t.resync_pending.lock());
        assert!(!*t.resync_in_flight.lock());
        // 补拉完成后,<= 41 的过期实时 WS 帧仍应被丢弃
        dispatch(
            &t,
            frame("meta", 7, 3001, Some(39), json!({"title": "stale-live"})),
        );
        assert!(drain(&mut rx).is_empty());
    }

    #[tokio::test]
    async fn fetch_history_since_does_not_drop_lower_seq_sibling_session() {
        let server = start_history_server(json!({
            "events": [
                frame("session.status", 7, 1500, Some(35), json!({"status": "idle"})),
                frame("session.status", 8, 1400, Some(22), json!({"status": "running"})),
            ],
            "next_from": 1501,
            "latest_seq": 35,
            "cursor_seq": 35,
        }))
        .await;
        let (t, mut rx) = test_transport(&server.base);
        t.session_id_map.lock().insert(8, 2);
        dispatch(
            &t,
            frame("connection.hello", 0, 1000, None, json!({"event_seq": 10})),
        );
        t.fetch_history_since(0).await.expect("multi-session backfill ok");
        let events = drain(&mut rx);
        // 两个会话都会请求一次 mock server,各收到 session 7 (seq=35) 和 session 8 (seq=22);
        // 关键是 session 8 的低序号 seq=22 不能被前一个会话的 cursor_seq=35 提前抬高 floor 而误杀。
        assert!(
            events.iter().any(|e| matches!(e, CoreEvent::BusEvent { id: 2, .. })),
            "lower-seq sibling session event must be delivered: {events:?}"
        );
        assert_eq!(t.stream_tracker.lock().last_seq(), 35);
    }

    // ---- P0.3 three-cursor ledger: offline REST fixture ----

    fn cursor_state_fixture() -> Value {
        json!({
            "node_id": "node-1",
            "session_id": "42",
            "news": 12,
            "seen": 7,
            "noted": 5,
            "unread": 5,
            "unnoted": 7,
            "retention_floor": 5,
        })
    }

    #[derive(Debug, Clone)]
    struct CursorRequest {
        line: String,
        auth: String,
        body: String,
    }

    struct CursorServer {
        base: String,
        requests: Arc<std::sync::Mutex<Vec<CursorRequest>>>,
    }

    impl CursorServer {
        fn requests(&self) -> Vec<CursorRequest> {
            self.requests.lock().unwrap().clone()
        }
    }

    /// Minimal local HTTP server, same style as `start_history_server`, but
    /// also records the bearer token and POST body with a configurable status.
    async fn start_cursor_server(status: u16, body: Value) -> CursorServer {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let requests = Arc::new(std::sync::Mutex::new(Vec::<CursorRequest>::new()));
        let recorded = Arc::clone(&requests);
        let payload = serde_json::to_string(&body).unwrap();
        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let recorded = Arc::clone(&recorded);
                let payload = payload.clone();
                tokio::spawn(async move {
                    let mut buf = [0u8; 8192];
                    let n = socket.read(&mut buf).await.unwrap_or(0);
                    let request = String::from_utf8_lossy(&buf[..n]).into_owned();
                    let (head, body) = request.split_once("\r\n\r\n").unwrap_or((request.as_str(), ""));
                    recorded.lock().unwrap().push(CursorRequest {
                        line: head.lines().next().unwrap_or("").to_string(),
                        auth: head
                            .lines()
                            .find(|line| line.to_ascii_lowercase().starts_with("authorization:"))
                            .unwrap_or("")
                            .to_string(),
                        body: body.to_string(),
                    });
                    let reason = if status == 200 { "OK" } else { "Not Found" };
                    let resp = format!(
                        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        payload.len(),
                        payload
                    );
                    let _ = socket.write_all(resp.as_bytes()).await;
                });
            }
        });
        CursorServer {
            base: format!("http://{addr}"),
            requests,
        }
    }

    #[test]
    fn cursor_path_encodes_session_ids_and_rejects_empty_ones() {
        assert_eq!(
            cursor_path("42").unwrap(),
            "/api/v1/messaging/sessions/42/cursor"
        );
        assert_eq!(
            cursor_path("session/a b?x=1").unwrap(),
            "/api/v1/messaging/sessions/session%2Fa%20b%3Fx%3D1/cursor"
        );
        assert!(cursor_path("").is_err());
    }

    #[test]
    fn cursor_advance_body_forwards_seq_verbatim_and_requires_one_cursor() {
        assert!(cursor_advance_body(None, None).is_err());
        assert_eq!(
            cursor_advance_body(Some(0), None).unwrap(),
            json!({ "seen": 0 })
        );
        assert_eq!(
            cursor_advance_body(None, Some(u64::from(u32::MAX) + 7)).unwrap(),
            json!({ "noted": 4294967302u64 })
        );
        assert_eq!(
            cursor_advance_body(Some(11), Some(9)).unwrap(),
            json!({ "seen": 11, "noted": 9 })
        );
    }

    #[tokio::test]
    async fn session_cursor_get_and_post_share_auth_path_and_parse_state() {
        let server = start_cursor_server(200, cursor_state_fixture()).await;
        let (t, _rx) = test_transport(&server.base);

        let read = t.get_session_cursor("42").await.unwrap().unwrap();
        assert_eq!(read.news, 12);
        assert_eq!(read.seen, 7);
        assert_eq!(read.noted, 5);
        assert_eq!(read.unread, 5);
        assert_eq!(read.unnoted, 7);
        assert_eq!(read.retention_floor, 5);

        let advanced = t
            .advance_session_cursor("42", Some(11), Some(9))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(advanced.seen, 7);

        let requests = server.requests();
        assert_eq!(requests.len(), 2);
        assert_eq!(
            requests[0].line,
            "GET /api/v1/messaging/sessions/42/cursor HTTP/1.1"
        );
        assert_eq!(requests[0].body, "");
        assert_eq!(
            requests[1].line,
            "POST /api/v1/messaging/sessions/42/cursor HTTP/1.1"
        );
        assert_eq!(
            serde_json::from_str::<Value>(&requests[1].body).unwrap(),
            json!({ "seen": 11, "noted": 9 })
        );
        for request in &requests {
            assert!(
                request.auth.to_ascii_lowercase().contains("bearer t"),
                "cursor request must reuse the transport bearer token: {request:?}"
            );
        }
    }

    #[tokio::test]
    async fn session_cursor_404_silently_degrades_and_other_errors_propagate() {
        let legacy = start_cursor_server(404, json!({ "error": "missing" })).await;
        let (t, _rx) = test_transport(&legacy.base);
        assert!(t.get_session_cursor("42").await.unwrap().is_none());
        assert!(t
            .advance_session_cursor("42", Some(11), None)
            .await
            .unwrap()
            .is_none());
        assert_eq!(legacy.requests().len(), 2);

        let broken = start_cursor_server(400, json!({ "error": "bad seq" })).await;
        let (t, _rx) = test_transport(&broken.base);
        let error = t.get_session_cursor("42").await.unwrap_err();
        assert_eq!(error.status, Some(400));
        assert!(error.message.contains("bad seq"));
    }
}
