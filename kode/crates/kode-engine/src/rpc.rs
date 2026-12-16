//! Authenticated local desktop RPC. The token is communicated only through the
//! daemon's inherited stdout (or an explicitly supplied, private connection
//! file). Never expose this transport to a renderer or the LAN.
use crate::{
    dispatch,
    host::{AppHandle, Channel},
};
use axum::{
    extract::{
        ws::{Message, WebSocket},
        Path, State, WebSocketUpgrade,
    },
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use futures_util::{SinkExt, StreamExt};
use kode_protocol::{
    HeartbeatPayload, ProtocolHello, StreamEnvelope, CONNECTION_HELLO_EVENT, STREAM_HEARTBEAT_EVENT,
};
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::{collections::HashMap, sync::Arc, time::Duration};
use tokio::sync::{mpsc, Notify};
use uuid::Uuid;

const QUEUE: usize = 512;
#[derive(Clone)]
pub struct Connection {
    tx: mpsc::Sender<Message>,
    disconnected: Arc<Notify>,
}

impl Connection {
    fn send(&self, message: Message) -> Result<(), String> {
        self.tx.try_send(message).map_err(|_| {
            // A slow consumer must not truncate a terminal stream. Terminate
            // this transport explicitly rather than hide a lost frame.
            self.disconnected.notify_one();
            "desktop stream disconnected or backpressured".into()
        })
    }
    pub fn bytes_channel(&self, id: u32) -> Channel<Vec<u8>> {
        let connection = self.clone();
        Channel::new(move |bytes: Vec<u8>| {
            let mut frame = Vec::with_capacity(4 + bytes.len());
            frame.extend_from_slice(&id.to_be_bytes());
            frame.extend(bytes);
            connection.send(Message::Binary(frame))
        })
    }
    pub fn unit_channel(&self, id: u32) -> Channel<()> {
        let connection = self.clone();
        Channel::new(move |_| connection.send(Message::Binary(id.to_be_bytes().to_vec())))
    }
}

#[derive(Default)]
struct Clients {
    seq: u64,
    active: HashMap<String, Connection>,
}

#[derive(Clone)]
struct Server {
    host: AppHandle,
    token: String,
    clients: Arc<Mutex<Clients>>,
}

fn allowed(headers: &HeaderMap, server: &Server) -> bool {
    headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        == Some(server.token.as_str())
}

fn event(clients: &Mutex<Clients>, name: &str, payload: Value) {
    let mut clients = clients.lock();
    clients.seq += 1;
    let frame = StreamEnvelope::new(clients.seq, kode_bridge::now_ms(), name, payload);
    if let Ok(text) = serde_json::to_string(&frame) {
        for connection in clients.active.values() {
            let _ = connection.send(Message::Text(text.clone()));
        }
    }
}

async fn invoke(
    State(server): State<Server>,
    Path((client, command)): Path<(String, String)>,
    headers: HeaderMap,
    Json(args): Json<Value>,
) -> Response {
    if !allowed(&headers, &server) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let connection = server.clients.lock().active.get(&client).cloned();
    let Some(connection) = connection else {
        return StatusCode::GONE.into_response();
    };
    if !args.is_object() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"error":"expected argument object"})),
        )
            .into_response();
    }
    // Run synchronous commands off the accept loop, with one Tokio runtime
    // for both sync and async service functions.
    let result = dispatch::invoke(&server.host, &connection, &command, args).await;
    match result {
        Ok(result) => Json(json!({"result":result})).into_response(),
        Err(error) => (StatusCode::BAD_REQUEST, Json(json!({"error":error}))).into_response(),
    }
}

async fn connect(
    State(server): State<Server>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    if !allowed(&headers, &server) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    ws.on_upgrade(move |socket| stream(server, socket))
}

async fn stream(server: Server, socket: WebSocket) {
    let (mut sender, mut receiver) = socket.split();
    let id = Uuid::new_v4().simple().to_string();
    let (tx, mut rx) = mpsc::channel(QUEUE);
    let connection = Connection {
        tx,
        disconnected: Arc::new(Notify::new()),
    };
    {
        let mut clients = server.clients.lock();
        // The desktop command surface owns one GUI lease. Native extension
        // pages are not clients and never receive the engine's administrator token.
        if !clients.active.is_empty() {
            return;
        }
        let hello = ProtocolHello::new(1)
            .with_server("desktop-engine", server.host.version())
            .with_event_cursor(clients.seq)
            .with_feature(kode_protocol::FEATURE_STREAM_HEARTBEAT)
            .with_capability("desktop.rpc.v1")
            .with_capability("desktop.pty.binary.v1")
            .into_value_with(json!({"connection_id": id}));
        let frame = StreamEnvelope::new(
            clients.seq,
            kode_bridge::now_ms(),
            CONNECTION_HELLO_EVENT,
            hello,
        );
        let _ = connection.send(Message::Text(
            serde_json::to_string(&frame).expect("hello serializes"),
        ));
        clients.active.insert(id.clone(), connection.clone());
    }
    let mut heartbeat = tokio::time::interval(Duration::from_secs(15));
    heartbeat.tick().await;
    loop {
        tokio::select! {
            biased;
            _ = connection.disconnected.notified() => break,
            incoming = receiver.next() => match incoming {
                Some(Ok(Message::Ping(bytes))) => { if sender.send(Message::Pong(bytes)).await.is_err() { break; } }
                Some(Ok(Message::Pong(_))) => {}
                _ => break,
            },
            frame = rx.recv() => match frame {
                Some(frame) => {
                    if !matches!(tokio::time::timeout(Duration::from_secs(10), sender.send(frame)).await, Ok(Ok(()))) { break; }
                }
                None => break,
            },
            _ = heartbeat.tick() => {
                let clients = server.clients.lock();
                let seq = clients.seq;
                let ts = kode_bridge::now_ms();
                let frame = StreamEnvelope::new(seq, ts, STREAM_HEARTBEAT_EVENT, HeartbeatPayload { seq, ts });
                // Queue after earlier events; do not let a heartbeat overtake
                // data already in the stream.
                if connection.send(Message::Text(serde_json::to_string(&frame).expect("heartbeat serializes"))).is_err() { break; }
            }
        }
    }
    server.clients.lock().active.remove(&id);
    let _ = tokio::time::timeout(Duration::from_secs(1), sender.close()).await;
}

fn router(server: Server) -> Router {
    Router::new()
        .route("/desktop/v1/stream", get(connect))
        .route("/desktop/v1/rpc/:client/:command", post(invoke))
        .with_state(server)
}

/// The desktop engine can run without a webview (and keeps running while
/// shells disconnect). The caller owns process lifecycle, not sessions.
pub async fn run(
    connection_file: Option<std::path::PathBuf>,
    stdio_ready: bool,
) -> anyhow::Result<()> {
    anyhow::ensure!(
        stdio_ready != connection_file.is_some(),
        "choose exactly one desktop bootstrap mode"
    );
    let parent_closed = if stdio_ready {
        // The owned daemon must not become an orphan when the shell crashes.
        let (tx, rx) = tokio::sync::oneshot::channel::<()>();
        std::thread::spawn(move || {
            let _ = std::io::copy(&mut std::io::stdin().lock(), &mut std::io::sink());
            let _ = tx.send(());
        });
        Some(rx)
    } else {
        None
    };
    std::env::set_var("KODE_GUI_RUNTIME", "1");
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let origin = format!("http://{}", listener.local_addr()?);
    let token = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let clients = Arc::new(Mutex::new(Clients::default()));
    let events = clients.clone();
    let log_dir = std::env::var_os("KODE_ENGINE_LOG_DIR")
        .map(std::path::PathBuf::from)
        .or_else(|| dirs::cache_dir().map(|dir| dir.join("kode/logs")))
        .ok_or_else(|| anyhow::anyhow!("log directory unavailable"))?;
    let resource_dir = std::env::var_os("KODE_ENGINE_RESOURCES").map(std::path::PathBuf::from);
    let host = AppHandle::new(
        env!("CARGO_PKG_VERSION").into(),
        resource_dir,
        log_dir.clone(),
        move |_, name, payload| {
            event(&events, name, payload);
            Ok(())
        },
    );
    let _logger = std::fs::create_dir_all(&log_dir)
        .and_then(|_| Ok(crate::diagnostics::init_logging(&log_dir).ok()))
        .ok();
    let init = host.clone();
    tokio::task::spawn_blocking(move || crate::initialize(&init)).await?;
    // Ready line is a private bootstrap record; no token in logs or process args.
    let ready = json!({"type":"kode.desktop.ready","version":1,"origin":origin,"token":token});
    if let Some(path) = &connection_file {
        use std::io::Write;
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(path)?;
        file.write_all(serde_json::to_string(&ready)?.as_bytes())?;
    }
    if stdio_ready {
        println!("{ready}");
    }
    let server = Server {
        host: host.clone(),
        token,
        clients,
    };
    let server = axum::serve(listener, router(server));
    tokio::select! {
        result = server => result?,
        _ = shutdown_signal() => {},
        _ = async {
            if let Some(rx) = parent_closed { let _ = rx.await; } else { std::future::pending::<()>().await; }
        } => {},
    }
    crate::freeze(&host);
    crate::commands::end_local_sessions(&host).await;
    crate::shell_pty::end_shells(&host).await;
    crate::stop_sidecars(&host);
    if let Some(path) = connection_file {
        let _ = std::fs::remove_file(path);
    }
    Ok(())
}

async fn shutdown_signal() {
    #[cfg(unix)]
    {
        if let Ok(mut signal) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            tokio::select! { _ = signal.recv() => {}, _ = tokio::signal::ctrl_c() => {} }
            return;
        }
    }
    let _ = tokio::signal::ctrl_c().await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;

    #[tokio::test]
    async fn desktop_rpc_requires_auth_and_a_live_connection() {
        let root = tempfile::tempdir().unwrap();
        let clients = Arc::new(Mutex::new(Clients::default()));
        let host = AppHandle::new("test".into(), None, root.path().into(), |_, _, _| Ok(()));
        let token = "a".repeat(64);
        let server = Server {
            host,
            token: token.clone(),
            clients: clients.clone(),
        };
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let task =
            tokio::spawn(async move { axum::serve(listener, router(server)).await.unwrap() });
        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let rpc = |id: &str, command: &str| format!("http://{addr}/desktop/v1/rpc/{id}/{command}");
        let response = http
            .post(rpc("invalid", "get_home_dir"))
            .json(&json!({}))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        let response = http
            .post(rpc("invalid", "get_home_dir"))
            .bearer_auth(&token)
            .json(&json!({}))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::GONE);

        let mut request = format!("ws://{addr}/desktop/v1/stream")
            .into_client_request()
            .unwrap();
        request
            .headers_mut()
            .insert("authorization", format!("Bearer {token}").parse().unwrap());
        let (mut socket, _) = tokio_tungstenite::connect_async(request).await.unwrap();
        let hello = socket.next().await.unwrap().unwrap().into_text().unwrap();
        let hello: StreamEnvelope = serde_json::from_str(&hello).unwrap();
        assert_eq!(hello.kind, CONNECTION_HELLO_EVENT);
        let id = hello.payload["connection_id"].as_str().unwrap();
        let response = http
            .post(rpc(id, "get_home_dir"))
            .bearer_auth(&token)
            .json(&json!({}))
            .send()
            .await
            .unwrap();
        assert!(response.status().is_success());
        let avatar = "gallery/GPT娘";
        let expected = crate::commands::resolve_bot_notification_avatar(avatar);
        for (args, result) in [
            (json!({ "avatar": avatar }), json!(expected)),
            (json!({ "id": avatar }), json!(expected)),
            (json!({ "avatar": "gallery/.." }), Value::Null),
            (json!({ "avatar": 42 }), Value::Null),
        ] {
            let response = http
                .post(rpc(id, "resolve_bot_notification_avatar"))
                .bearer_auth(&token)
                .json(&args)
                .send()
                .await
                .unwrap();
            assert!(response.status().is_success());
            let payload: Value = response.json().await.unwrap();
            assert_eq!(payload.get("result"), Some(&result));
        }
        let response = http
            .post(rpc(id, "unknown_command"))
            .bearer_auth(&token)
            .json(&json!({}))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);

        event(&clients, "test-event", json!({"ok":true}));
        let frame: StreamEnvelope =
            serde_json::from_str(&socket.next().await.unwrap().unwrap().into_text().unwrap())
                .unwrap();
        assert_eq!(frame.seq, hello.seq + 1);
        assert_eq!(frame.payload["ok"], true);
        let connection = clients.lock().active.get(id).unwrap().clone();
        connection
            .bytes_channel(42)
            .send(vec![0, 255, 27, 91])
            .unwrap();
        let bytes = socket.next().await.unwrap().unwrap().into_data();
        assert_eq!(bytes, [0, 0, 0, 42, 0, 255, 27, 91]);
        socket.close(None).await.unwrap();
        task.abort();
    }

    #[tokio::test]
    async fn byte_channel_backpressure_disconnects_instead_of_silently_lagging() {
        let (tx, _rx) = mpsc::channel(1);
        let connection = Connection {
            tx,
            disconnected: Arc::new(Notify::new()),
        };
        let channel = connection.bytes_channel(1);
        assert!(channel.send(vec![1]).is_ok());
        assert!(channel.send(vec![2]).is_err());
        tokio::time::timeout(
            Duration::from_millis(100),
            connection.disconnected.notified(),
        )
        .await
        .unwrap();
    }
}
