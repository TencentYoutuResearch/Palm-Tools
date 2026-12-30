//! End-to-end relay tests over real sockets. A fake desktop agent speaks the
//! agent protocol; the phone side uses the REST routes and `/ws`.

use std::{sync::Arc, time::Duration};

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::net::TcpStream;
use tokio_tungstenite::{
    connect_async,
    tungstenite::{client::IntoClientRequest, http::HeaderValue, Message},
    MaybeTlsStream, WebSocketStream,
};

use crate::{build_router, identity::StaticVerifier, RelayState, RelayTimings, DEVICE_HEADER};

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

const ALICE: &str = "tok-alice";
const ALICE_PHONE: &str = "tok-alice-phone";
const BOB: &str = "tok-bob";
const WAIT: Duration = Duration::from_secs(3);

struct Harness {
    base: String,
    verifier: Arc<StaticVerifier>,
    state: RelayState,
    http: reqwest::Client,
    server: tokio::task::JoinHandle<()>,
    sweeper: Option<tokio::task::JoinHandle<()>>,
}

impl Drop for Harness {
    fn drop(&mut self) {
        self.server.abort();
        if let Some(sweeper) = &self.sweeper {
            sweeper.abort();
        }
    }
}

async fn harness() -> Harness {
    harness_with_db(None).await
}

async fn harness_with_db(path: Option<&std::path::Path>) -> Harness {
    let verifier = StaticVerifier::new([
        (ALICE.to_string(), "alice".to_string()),
        (ALICE_PHONE.to_string(), "alice".to_string()),
        (BOB.to_string(), "bob".to_string()),
    ]);
    let timings = RelayTimings {
        viewer_lease: Duration::from_millis(400),
        snapshot_wait: Duration::from_secs(2),
        setup_timeout: Duration::from_secs(2),
        reverify_interval: Duration::from_millis(200),
        sweep_interval: Duration::from_millis(50),
        ..RelayTimings::default()
    };
    let mut state =
        RelayState::new(verifier.clone(), timings).with_issuer("https://issuer.example.com");
    if let Some(path) = path {
        state = state.with_state_db(path).unwrap();
    }
    let sweeper = state.spawn_sweeper();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let router = build_router(state.clone());
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    Harness {
        base: format!("http://{addr}"),
        verifier,
        state,
        http: reqwest::Client::new(),
        server,
        sweeper: Some(sweeper),
    }
}

impl Harness {
    async fn connect(&self, path: &str, token: &str) -> Result<Socket, String> {
        let mut request = format!("{}{}", self.base.replacen("http", "ws", 1), path)
            .into_client_request()
            .unwrap();
        request.headers_mut().insert(
            "Authorization",
            HeaderValue::from_str(&format!("Bearer {token}")).unwrap(),
        );
        connect_async(request)
            .await
            .map(|(socket, _)| socket)
            .map_err(|error| error.to_string())
    }

    async fn agent(&self, token: &str, device: &str) -> Agent {
        let socket = self
            .connect(
                &format!("/api/v1/agent/ws?device_id={device}&name=Desk"),
                token,
            )
            .await
            .expect("agent connects");
        let mut agent = Agent { socket };
        let hello = agent.frame().await;
        assert_eq!(hello["type"], "server.hello");
        assert_eq!(hello["sync_enabled"], false, "nobody is viewing yet");
        agent
    }

    async fn phone(&self, token: &str, device: &str) -> Socket {
        let mut socket = self
            .connect(&format!("/ws?device_id={device}"), token)
            .await
            .expect("phone connects");
        let hello = next_json(&mut socket).await;
        assert_eq!(hello["type"], "connection.hello");
        socket
    }

    async fn call(
        &self,
        method: reqwest::Method,
        path: &str,
        token: &str,
        device: &str,
        body: Option<Value>,
    ) -> (u16, Value) {
        let mut request = self
            .http
            .request(method, format!("{}{}", self.base, path))
            .bearer_auth(token)
            .header(DEVICE_HEADER, device);
        if let Some(body) = body {
            request = request.json(&body);
        }
        let response = request.send().await.expect("request");
        let status = response.status().as_u16();
        (status, response.json().await.unwrap_or(Value::Null))
    }

    async fn get(&self, path: &str, token: &str, device: &str) -> (u16, Value) {
        self.call(reqwest::Method::GET, path, token, device, None)
            .await
    }
}

struct Agent {
    socket: Socket,
}

impl Agent {
    async fn frame(&mut self) -> Value {
        loop {
            let frame = next_json(&mut self.socket).await;
            if frame["type"] != "pong" {
                return frame;
            }
        }
    }

    async fn send(&mut self, value: Value) {
        self.socket
            .send(Message::Text(value.to_string()))
            .await
            .expect("agent send");
    }

    /// Waits for the viewer gate and answers an enable with a snapshot.
    async fn expect_gate(&mut self, enabled: bool, sessions: Value) {
        let frame = self.frame().await;
        assert_eq!(frame["type"], "binding.changed", "unexpected {frame}");
        assert_eq!(frame["sync_enabled"], enabled);
        if enabled {
            self.send(json!({"type": "hello", "boot_id": "boot-1", "sessions": sessions}))
                .await;
        }
    }
}

async fn next_json(socket: &mut Socket) -> Value {
    loop {
        let message = tokio::time::timeout(WAIT, socket.next())
            .await
            .expect("frame before timeout")
            .expect("socket open")
            .expect("frame");
        if let Message::Text(raw) = message {
            return serde_json::from_str(&raw).expect("json frame");
        }
    }
}

async fn assert_quiet(socket: &mut Socket) {
    let next = tokio::time::timeout(Duration::from_millis(300), socket.next()).await;
    assert!(next.is_err(), "expected no frame, got {next:?}");
}

fn session(local_id: u64, title: &str) -> Value {
    json!({"local_id": local_id, "dto": {"id": local_id, "title": title, "status": "idle"}})
}

#[tokio::test]
async fn rest_activity_opens_the_stream_and_the_lease_closes_it() {
    let h = harness().await;
    let mut agent = h.agent(ALICE, "desk").await;

    let list = tokio::spawn({
        let base = h.base.clone();
        async move {
            reqwest::Client::new()
                .get(format!("{base}/api/v1/sessions"))
                .bearer_auth(ALICE_PHONE)
                .header(DEVICE_HEADER, "desk")
                .send()
                .await
                .unwrap()
                .json::<Value>()
                .await
                .unwrap()
        }
    });
    agent.expect_gate(true, json!([session(7, "build")])).await;
    let listed = list.await.unwrap();
    assert_eq!(listed["sessions"][0]["title"], "build");
    assert_eq!(
        listed["sessions"][0]["id"], 1,
        "phone ids are relay-assigned"
    );

    // No socket and no further REST calls: the lease expires and the
    // desktop is told to stop uploading.
    agent.expect_gate(false, json!([])).await;
}

#[tokio::test]
async fn phone_socket_keeps_streaming_until_it_closes() {
    let h = harness().await;
    let mut agent = h.agent(ALICE, "desk").await;
    let mut phone = h.phone(ALICE_PHONE, "desk").await;
    agent.expect_gate(true, json!([session(7, "build")])).await;
    let created = next_json(&mut phone).await;
    assert_eq!(created["type"], "session.created");
    assert_eq!(created["payload"]["title"], "build");

    agent
        .send(
            json!({"type": "event", "boot_id": "boot-1", "local_session_id": 7,
            "event": {"session_id": 7, "ts": 10, "type": "message", "payload": {"text": "hi"}}}),
        )
        .await;
    agent
        .send(
            json!({"type": "event", "boot_id": "boot-1", "local_session_id": 7,
            "event": {"session_id": 7, "ts": 11, "type": "pty_bytes", "payload": {}}}),
        )
        .await;
    let message = next_json(&mut phone).await;
    assert_eq!(message["type"], "message");
    assert_eq!(message["session_id"], created["session_id"]);
    assert_quiet(&mut phone).await;

    // Still viewing well past the lease: the gate stays open.
    tokio::time::sleep(Duration::from_millis(600)).await;
    phone.close(None).await.unwrap();
    agent.expect_gate(false, json!([])).await;
}

#[tokio::test]
async fn accounts_are_isolated_even_with_identical_device_ids() {
    let h = harness().await;
    let mut alice_agent = h.agent(ALICE, "desk").await;
    // Same device id in another account is a different desktop, not a conflict.
    let mut bob_agent = h.agent(BOB, "desk").await;
    let _bob_only = h.agent(BOB, "bob-laptop").await;

    let (_, alice_devices) = h.get("/api/v1/account/devices", ALICE_PHONE, "desk").await;
    let ids: Vec<&str> = alice_devices["devices"]
        .as_array()
        .unwrap()
        .iter()
        .map(|d| d["device_id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, ["desk"]);

    let mut alice_phone = h.phone(ALICE_PHONE, "desk").await;
    alice_agent
        .expect_gate(true, json!([session(1, "alice-secret")]))
        .await;
    let _ = next_json(&mut alice_phone).await;
    let mut bob_phone = h.phone(BOB, "desk").await;
    bob_agent
        .expect_gate(true, json!([session(1, "bob-work")]))
        .await;
    let bob_created = next_json(&mut bob_phone).await;
    assert_eq!(bob_created["payload"]["title"], "bob-work");

    alice_agent
        .send(json!({"type": "event", "boot_id": "boot-1", "local_session_id": 1,
            "event": {"session_id": 1, "ts": 20, "type": "message", "payload": {"text": "alice only"}}}))
        .await;
    assert_eq!(
        next_json(&mut alice_phone).await["payload"]["text"],
        "alice only"
    );
    assert_quiet(&mut bob_phone).await;

    let (_, bob_list) = h.get("/api/v1/sessions", BOB, "desk").await;
    assert_eq!(bob_list["sessions"].as_array().unwrap().len(), 1);
    assert_eq!(bob_list["sessions"][0]["title"], "bob-work");

    // Bob's input goes to Bob's desktop only.
    let (status, _) = h
        .call(
            reqwest::Method::POST,
            "/api/v1/sessions/1/input",
            BOB,
            "desk",
            Some(json!({"text": "ls"})),
        )
        .await;
    assert_eq!(status, 202);
    let command = bob_agent.frame().await;
    assert_eq!(command["type"], "command");
    assert_eq!(command["local_session_id"], 1);
    assert_quiet(&mut alice_agent.socket).await;
}

#[tokio::test]
async fn node_header_routes_only_within_the_authenticated_tenant() {
    let h = harness().await;
    let _agent = h.agent(ALICE, "alice-desk").await;
    for (token, expected) in [(ALICE_PHONE, 200), (BOB, 404)] {
        let response = h.http.get(format!("{}/api/v1/sessions", h.base))
            .bearer_auth(token)
            .header(kode_relay_protocol::NODE_HEADER, "alice-desk")
            .header(DEVICE_HEADER, "other")
            .send().await.unwrap();
        assert_eq!(response.status().as_u16(), expected);
    }
}

#[tokio::test]
async fn every_device_route_hides_foreign_devices() {
    let h = harness().await;
    let mut agent = h.agent(ALICE, "alice-desk").await;
    let mut phone = h.phone(ALICE_PHONE, "alice-desk").await;
    agent
        .expect_gate(true, json!([session(3, "private")]))
        .await;
    let _ = next_json(&mut phone).await;

    use reqwest::Method;
    let routes: Vec<(Method, &str, Option<Value>)> = vec![
        (Method::GET, "/api/v1/sessions", None),
        (
            Method::POST,
            "/api/v1/sessions",
            Some(json!({"backend_key": "claude", "cwd": null, "model": null})),
        ),
        (Method::GET, "/api/v1/sessions/1", None),
        (Method::DELETE, "/api/v1/sessions/1", None),
        (Method::GET, "/api/v1/sessions/1/media?path=clip.mp4", None),
        (Method::GET, "/api/v1/sessions/1/fs-stat?path=clip.mp4", None),
        (Method::GET, "/api/v1/sessions/1/fs-list?path=folder", None),
        (Method::GET, "/api/v1/sessions/1/fs-download?path=clip.mp4", None),
        (Method::GET, "/api/v1/sessions/1/fs-archive?path=folder", None),
        (Method::GET, "/api/v1/sessions/1/history", None),
        (
            Method::POST,
            "/api/v1/sessions/1/input",
            Some(json!({"text": "rm -rf"})),
        ),
        (Method::POST, "/api/v1/sessions/1/interrupt", None),
        (
            Method::POST,
            "/api/v1/sessions/1/answer",
            Some(json!({"choice_index": 0})),
        ),
        (
            Method::POST,
            "/api/v1/sessions/1/plan_response",
            Some(json!({"accept": true})),
        ),
        (
            Method::POST,
            "/api/v1/sessions/1/mode",
            Some(json!({"mode": "plan"})),
        ),
        (
            Method::POST,
            "/api/v1/sessions/1/model",
            Some(json!({"model": "m"})),
        ),
        (Method::GET, "/api/v1/backends", None),
        (Method::GET, "/api/v1/backends/claude/models", None),
        (Method::GET, "/api/v1/messaging/workbench/bots", None),
        (Method::GET, "/api/v1/fs/list", None),
        (Method::GET, "/api/v1/images/0123456789abcdef0123456789abcdef", None),
        (
            Method::POST,
            "/api/v1/attachments",
            Some(json!({"upload_id":"upload-1","name":"a.png","size":1,"offset":0,"data":"YQ=="})),
        ),
    ];
    for (method, path, body) in routes {
        let mut request = h
            .http
            .request(method.clone(), format!("{}{}", h.base, path))
            .bearer_auth(BOB)
            .header(DEVICE_HEADER, "alice-desk")
            .header("Idempotency-Key", "k1");
        if let Some(body) = body {
            request = request.json(&body);
        }
        let status = request.send().await.unwrap().status().as_u16();
        assert_eq!(
            status, 404,
            "{method} {path} must not reach another account"
        );
    }
    assert!(h.connect("/ws?device_id=alice-desk", BOB).await.is_err());
    assert_quiet(&mut agent.socket).await;

    // Missing or forged tokens are rejected before any lookup.
    assert_eq!(
        h.get("/api/v1/sessions", "forged", "alice-desk").await.0,
        401
    );
    assert!(h
        .connect("/api/v1/agent/ws?device_id=x", "forged")
        .await
        .is_err());
}

#[tokio::test]
async fn durable_device_and_delivery_receipts_survive_relay_restart() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("relay.sqlite");
    let (session_id, settled, pending, epoch) = {
        let relay = harness_with_db(Some(&db)).await;
        let mut agent = relay.agent(ALICE, "desk").await;
        let mut phone = relay.phone(ALICE_PHONE, "desk").await;
        let gate = agent.frame().await;
        assert_eq!(gate["sync_enabled"], true);
        agent
            .send(json!({
                "type": "hello", "boot_id": "boot-1", "sessions": [session(9, "durable")],
                "canonical_node_id": "canonical", "messaging_node_id": "hub-node",
                "node_aliases": ["old-node"], "capabilities": ["git"],
                "os_arch": "macos-arm64", "repos": ["org/repo"],
            }))
            .await;
        let session_id = next_json(&mut phone).await["session_id"].as_i64().unwrap();
        let settled = durable_input(&relay, session_id, "settled").await;
        assert_eq!(agent.frame().await["command_id"], settled["command_id"]);
        let _ = next_json(&mut phone).await;
        agent.send(json!({"type": "command.result", "command_id": settled["command_id"], "status": "executed"})).await;
        assert_eq!(next_json(&mut phone).await["payload"]["status"], "executed");
        let pending = durable_input(&relay, session_id, "pending").await;
        assert_eq!(agent.frame().await["command_id"], pending["command_id"]);
        let epoch = relay.state.tenant_for("alice").lock().devices["desk"].fencing_epoch;
        agent.socket.close(None).await.unwrap();
        (session_id, settled, pending, epoch)
    };

    let relay = harness_with_db(Some(&db)).await;
    let (_, rows) = relay.get("/api/v1/account/devices", ALICE, "desk").await;
    let device = &rows["devices"][0];
    assert_eq!(device["online"], false);
    assert_eq!(device["fencing_epoch"], epoch + 1);
    assert_eq!(device["canonical_node_id"], "canonical");
    assert_eq!(device["messaging_node_id"], "hub-node");
    assert_eq!(device["node_aliases"], json!(["old-node"]));
    assert_eq!(device["capabilities"], json!(["git"]));
    assert_eq!(device["os_arch"], "macos-arm64");
    assert_eq!(device["repos"], json!(["org/repo"]));
    let (_, foreign) = relay.get("/api/v1/account/devices", BOB, "desk").await;
    assert_eq!(foreign["devices"], json!([]));

    {
        let tenant = relay.state.tenant_for("alice");
        let tenant = tenant.lock();
        let recovered = &tenant.devices["desk"];
        let old = crate::tenant::Device::new("Stale writer".into(), 0);
        let store = relay.state.inner.state_db.as_ref().unwrap();
        assert!(store.save("alice", "desk", &old, epoch).is_err());
        assert_eq!(recovered.commands.len(), 2);
    }
    let retry = durable_input(&relay, session_id, "settled").await;
    assert_eq!(retry["deduplicated"], true);
    assert_eq!(retry["command_id"], settled["command_id"]);
    assert_eq!(retry["status"], "executed");
    let socket = relay.connect("/api/v1/agent/ws?device_id=desk&name=Desk", ALICE).await.unwrap();
    let mut agent = Agent { socket };
    assert_eq!(agent.frame().await["type"], "server.hello");
    agent
        .send(json!({"type": "hello", "boot_id": "boot-1", "sessions": []}))
        .await;
    assert_eq!(agent.frame().await["command_id"], pending["command_id"]);
}

async fn durable_input(relay: &Harness, session_id: i64, key: &str) -> Value {
    let response = relay
        .http
        .post(format!("{}/api/v1/sessions/{session_id}/input", relay.base))
        .bearer_auth(ALICE_PHONE)
        .header(DEVICE_HEADER, "desk")
        .header("Idempotency-Key", key)
        .json(&json!({"text": "durable fixture"}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::ACCEPTED);
    response.json().await.unwrap()
}

#[tokio::test]
async fn input_mode_is_forwarded_and_invalid_values_are_rejected() {
    let h = harness().await;
    let mut agent = h.agent(ALICE, "desk").await;
    let mut phone = h.phone(ALICE_PHONE, "desk").await;
    agent.expect_gate(true, json!([session(9, "tests")])).await;
    let session_id = next_json(&mut phone).await["session_id"].as_i64().unwrap();
    let path = format!("/api/v1/sessions/{session_id}/input");

    let (status, body) = h
        .call(
            reqwest::Method::POST,
            &path,
            ALICE_PHONE,
            "desk",
            Some(json!({"text": "redirect", "mode": "steer"})),
        )
        .await;
    assert_eq!(status, 202, "{body}");
    let command = agent.frame().await;
    assert_eq!(command["payload"]["text"], "redirect");
    assert_eq!(command["payload"]["mode"], "steer");

    let (status, body) = h
        .call(
            reqwest::Method::POST,
            &path,
            ALICE_PHONE,
            "desk",
            Some(json!({"text": "bad", "mode": "warp"})),
        )
        .await;
    assert_eq!(status, 400, "{body}");
    assert_eq!(body["error"], "bad_request");
    assert!(body["detail"].as_str().unwrap_or_default().contains("unsupported input mode"));
}

#[tokio::test]
async fn commands_settle_through_history_and_deduplicate() {
    let h = harness().await;
    let mut agent = h.agent(ALICE, "desk").await;
    let mut phone = h.phone(ALICE_PHONE, "desk").await;
    agent.expect_gate(true, json!([session(9, "tests")])).await;
    let session_id = next_json(&mut phone).await["session_id"].as_i64().unwrap();
    let input = format!("/api/v1/sessions/{session_id}/input");

    let send = |key: &'static str| {
        h.http
            .post(format!("{}{}", h.base, input))
            .bearer_auth(ALICE_PHONE)
            .header(DEVICE_HEADER, "desk")
            .header("Idempotency-Key", key)
            .json(&json!({"text": "cargo test"}))
            .send()
    };
    let first: Value = send("same").await.unwrap().json().await.unwrap();
    assert_eq!(first["status"], "dispatched");
    let again: Value = send("same").await.unwrap().json().await.unwrap();
    assert_eq!(again["deduplicated"], true);
    assert_eq!(again["command_id"], first["command_id"]);

    let command = agent.frame().await;
    assert_eq!(command["payload"]["text"], "cargo test");
    assert_eq!(command["local_session_id"], 9);
    let command_id = command["command_id"].as_str().unwrap().to_string();
    assert_eq!(
        next_json(&mut phone).await["payload"]["status"],
        "dispatched"
    );
    for status in ["accepted", "executed"] {
        agent
            .send(json!({"type": "command.result", "command_id": command_id, "status": status}))
            .await;
        assert_eq!(next_json(&mut phone).await["payload"]["status"], status);
    }
    // A stale acceptance after the terminal receipt is ignored.
    agent
        .send(json!({"type": "command.result", "command_id": command_id, "status": "accepted"}))
        .await;
    assert_quiet(&mut phone).await;

    let history = tokio::spawn({
        let base = h.base.clone();
        async move {
            reqwest::Client::new()
                .get(format!("{base}/api/v1/sessions/{session_id}/history"))
                .bearer_auth(ALICE_PHONE)
                .header(DEVICE_HEADER, "desk")
                .send()
                .await
                .unwrap()
                .json::<Value>()
                .await
                .unwrap()
        }
    });
    let request = agent.frame().await;
    assert_eq!(request["type"], "setup.request");
    assert_eq!(request["kind"], "history");
    assert_eq!(request["payload"]["local_session_id"], 9);
    agent
        .send(
            json!({"type": "setup.result", "request_id": request["request_id"], "boot_id": "boot-1",
            "status": 200, "body": {"events": [
                {"session_id": 9, "ts": 1, "type": "message", "payload": {"text": "earlier"}},
                {"session_id": 9, "ts": 2, "type": "session.status", "payload": {"status": "busy"}}
            ]}}),
        )
        .await;
    let events = history.await.unwrap()["events"].as_array().unwrap().clone();
    assert_eq!(events[0]["payload"]["text"], "earlier");
    assert_eq!(events[0]["session_id"], session_id);
    assert!(events.iter().all(|e| e["type"] != "session.status"));
    let receipt = events
        .iter()
        .find(|e| e["type"] == "command.status")
        .expect("receipt");
    assert_eq!(receipt["payload"]["status"], "executed");
}

#[tokio::test]
async fn attachment_chunks_reach_the_desktop_and_oversize_is_rejected() {
    let h = harness().await;
    let mut agent = h.agent(ALICE, "desk").await;
    let mut phone = h.phone(ALICE_PHONE, "desk").await;
    agent.expect_gate(true, json!([session(4, "files")])).await;
    let _ = next_json(&mut phone).await;

    let (status, _) = h
        .call(
            reqwest::Method::POST,
            "/api/v1/attachments",
            ALICE_PHONE,
            "desk",
            Some(json!({"upload_id":"upload-1","name":"big.mov",
                "size": kode_relay_protocol::MAX_ATTACHMENT_BYTES + 1,"offset":0,"data":"YQ=="})),
        )
        .await;
    assert_eq!(status, 400, "the relay bounds the declared size");

    let upload = tokio::spawn({
        let base = h.base.clone();
        async move {
            let response = reqwest::Client::new()
                .post(format!("{base}/api/v1/attachments"))
                .bearer_auth(ALICE_PHONE)
                .header(DEVICE_HEADER, "desk")
                .json(&json!({"upload_id":"upload-1","name":"a.png","size":1,"offset":0,"data":"YQ=="}))
                .send()
                .await
                .unwrap();
            (
                response.status().as_u16(),
                response.json::<Value>().await.unwrap(),
            )
        }
    });
    let request = agent.frame().await;
    assert_eq!(request["type"], "setup.request");
    assert_eq!(request["kind"], kode_relay_protocol::SETUP_KIND_ATTACHMENT);
    assert_eq!(request["payload"]["data"], "YQ==");
    agent
        .send(json!({"type": "setup.result", "request_id": request["request_id"], "boot_id": "boot-1",
            "status": 200, "body": {"complete": true, "path": "/tmp/kode-attachments/upload-1/a.png"}}))
        .await;
    let (status, body) = upload.await.unwrap();
    assert_eq!(status, 200);
    assert_eq!(body["path"], "/tmp/kode-attachments/upload-1/a.png");
}

#[tokio::test]
async fn model_quota_tunnels_force_and_maps_legacy_desktop_response() {
    let h = harness().await;
    let mut agent = h.agent(ALICE, "desk").await;
    let url = format!("{}/api/v1/model-quota?force=1", h.base);
    assert_eq!(h.http.get(&url).send().await.unwrap().status(), 401);
    let mut phone = h.phone(ALICE_PHONE, "desk").await;
    agent.expect_gate(true, json!([session(4, "quota")])).await;
    let _ = next_json(&mut phone).await;
    let request = h.http.get(url).bearer_auth(ALICE_PHONE).header(DEVICE_HEADER, "desk");
    let response = tokio::spawn(async move { request.send().await.unwrap() });
    let frame = agent.frame().await;
    assert_eq!(frame["kind"], kode_relay_protocol::SETUP_KIND_MODEL_QUOTA);
    assert_eq!(frame["payload"], json!({"force": 1}));
    agent.send(json!({
        "type": "setup.result", "request_id": frame["request_id"], "boot_id": "boot-1",
        "status": 400, "body": {"error": "bad_request", "detail": "Unsupported mobile setup operation"}
    })).await;
    assert_eq!(response.await.unwrap().status(), 404);
}

#[tokio::test]
async fn media_seek_streams_only_the_requested_bytes_from_the_desktop() {
    use reqwest::Method;
    let h = harness().await;
    let mut agent = h.agent(ALICE, "desk").await;
    let mut phone = h.phone(ALICE_PHONE, "desk").await;
    agent.expect_gate(true, json!([session(4, "files")])).await;
    let _ = next_json(&mut phone).await;
    let url = format!("{}/api/v1/sessions/1/media?path=clip.mp4", h.base);
    let request = |method| h.http.request(method, &url)
        .bearer_auth(ALICE_PHONE).header(DEVICE_HEADER, "desk");
    for (range, offset, data) in [("bytes=0-1", 0, "YWI="), ("bytes=59999998-", 59_999_998, "ZWY=")] {
        let request = request(Method::GET).header("Range", range);
        let response = tokio::spawn(async move { request.send().await.unwrap() });
        let frame = agent.frame().await;
        assert_eq!(frame["kind"], kode_relay_protocol::SETUP_KIND_FILE_PREVIEW);
        assert_eq!(frame["payload"]["local_session_id"], 4);
        assert_eq!(frame["payload"]["media"], true);
        assert_eq!(frame["payload"]["offset"], offset);
        assert_eq!(frame["payload"]["chunk_limit"], if offset == 0 { 2 } else { kode_relay_protocol::IMAGE_CHUNK_BYTES });
        agent.send(json!({"type":"setup.result", "request_id":frame["request_id"],
            "boot_id":"boot-1", "status":200, "body":{
                "mime":"video/mp4", "size":60_000_000, "offset":offset, "data":data, "mtime":"1.00000000"
            }})).await;
        let response = response.await.unwrap();
        assert_eq!(response.status(), 206);
        assert_eq!(response.headers()["content-range"], format!("bytes {offset}-{}/60000000", offset + 1));
        assert_eq!(response.bytes().await.unwrap(), if offset == 0 { &b"ab"[..] } else { &b"ef"[..] });
    }
    let etag = kode_relay_protocol::media::weak_etag(60_000_000, "1.00000000").unwrap();
    for (request, status) in [
        (request(Method::HEAD).header("Range", "bytes=0-1"), 206),
        (request(Method::GET).header("If-None-Match", &etag), 304),
    ] {
        let response = tokio::spawn(async move { request.send().await.unwrap() });
        let frame = agent.frame().await;
        assert_eq!(frame["payload"]["operation"], "stat");
        assert_eq!(frame["payload"]["offset"], 0);
        assert!(frame["payload"]["chunk_limit"].is_null());
        agent.send(json!({"type":"setup.result", "request_id":frame["request_id"],
            "boot_id":"boot-1", "status":200, "body":{
                "mime":"video/mp4", "size":60_000_000, "kind":"video", "mtimeMs":1000,"etag":etag
            }})).await;
        let response = response.await.unwrap();
        assert_eq!(response.status(), status);
        assert_eq!(response.headers()["etag"], etag);
        if status == 206 {
            assert_eq!(response.headers()["content-length"], "2");
        }
        assert!(response.bytes().await.unwrap().is_empty());
    }
}

#[tokio::test]
async fn directory_archive_streams_as_an_owner_download() {
    let h = harness().await;
    let mut agent = h.agent(ALICE, "desk").await;
    let mut phone = h.phone(ALICE_PHONE, "desk").await;
    agent.expect_gate(true, json!([session(4, "files")])).await;
    let _ = next_json(&mut phone).await;

    let request = h.http.get(format!("{}/api/v1/sessions/1/fs-archive?path=folder", h.base))
        .bearer_auth(ALICE_PHONE)
        .header(DEVICE_HEADER, "desk")
        .header("Range", "bytes=1-2");
    let reply = tokio::spawn(async move { request.send().await.unwrap() });
    let frame = agent.frame().await;
    let payload = &frame["payload"];
    assert_eq!(payload["local_session_id"], 4);
    assert_eq!(payload["operation"], "archive");
    assert_eq!(payload["offset"], 0);
    assert!(uuid::Uuid::parse_str(payload["archive_id"].as_str().unwrap()).is_ok());
    agent.send(json!({"type":"setup.result","request_id":frame["request_id"],
        "boot_id":"boot-1","status":200,"body":{
            "mime":"application/octet-stream","size":3,"offset":0,"data":"YWJj"
        }})).await;
    let response = reply.await.unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(response.headers()["content-disposition"], "attachment; filename*=UTF-8''folder.zip");
    assert_eq!(response.bytes().await.unwrap(), &b"abc"[..]);
}

#[tokio::test]
async fn node_archive_chunk_keeps_session_scope_offset_and_archive_handle() {
    let h = harness().await;
    let mut agent = h.agent(ALICE, "desk").await;
    let mut phone = h.phone(ALICE_PHONE, "desk").await;
    agent.expect_gate(true, json!([session(4, "files")])).await;
    let _ = next_json(&mut phone).await;

    let archive_id = uuid::Uuid::new_v4();
    let request = h.http.get(format!(
        "{}/api/v1/sessions/1/fs-archive?path=folder&chunk=true&offset=7&archive_id={archive_id}&node_id=ignored",
        h.base
    )).bearer_auth(ALICE_PHONE).header(DEVICE_HEADER, "desk");
    let reply = tokio::spawn(async move { request.send().await.unwrap() });
    let frame = agent.frame().await;
    assert_eq!(frame["kind"], kode_relay_protocol::SETUP_KIND_FILE_PREVIEW);
    assert_eq!(frame["payload"], json!({
        "local_session_id":4,"path":"folder","offset":7,"media":true,
        "archive_id":archive_id.to_string(),"operation":"archive","local_only":true
    }));
    let body = json!({"size":8,"offset":7,"data":"YQ==","complete":true,"mime":"application/octet-stream"});
    agent.send(json!({"type":"setup.result","request_id":frame["request_id"],
        "boot_id":"boot-1","status":200,"body":body})).await;
    assert_eq!(reply.await.unwrap().json::<Value>().await.unwrap(), body);
}

#[tokio::test]
async fn image_chunks_are_read_from_the_desktop() {
    let h = harness().await;
    let mut agent = h.agent(ALICE, "desk").await;
    let mut phone = h.phone(ALICE_PHONE, "desk").await;
    agent.expect_gate(true, json!([session(4, "files")])).await;
    let _ = next_json(&mut phone).await;

    let read = tokio::spawn({
        let base = h.base.clone();
        async move {
            let response = reqwest::Client::new()
                .get(format!("{base}/api/v1/images/abc123?offset=7"))
                .bearer_auth(ALICE_PHONE)
                .header(DEVICE_HEADER, "desk")
                .send()
                .await
                .unwrap();
            (
                response.status().as_u16(),
                response.json::<Value>().await.unwrap(),
            )
        }
    });
    let request = agent.frame().await;
    assert_eq!(request["type"], "setup.request");
    assert_eq!(request["kind"], kode_relay_protocol::SETUP_KIND_IMAGE);
    assert_eq!(request["payload"], json!({"id": "abc123", "offset": 7}));
    agent
        .send(json!({"type": "setup.result", "request_id": request["request_id"], "boot_id": "boot-1",
            "status": 200, "body": {"id": "abc123", "data": "YQ==", "complete": true}}))
        .await;
    let (status, body) = read.await.unwrap();
    assert_eq!(status, 200);
    assert_eq!(body["data"], "YQ==");
}

#[tokio::test]
async fn offline_desktops_reject_commands_and_duplicate_agents() {
    let h = harness().await;
    let mut agent = h.agent(ALICE, "desk").await;
    assert!(
        h.connect("/api/v1/agent/ws?device_id=desk", ALICE)
            .await
            .is_err(),
        "a second process for the same device is rejected"
    );
    let mut phone = h.phone(ALICE_PHONE, "desk").await;
    agent.expect_gate(true, json!([session(2, "x")])).await;
    let session_id = next_json(&mut phone).await["session_id"].as_i64().unwrap();
    agent.socket.close(None).await.unwrap();
    tokio::time::sleep(Duration::from_millis(100)).await;

    let (status, body) = h
        .call(
            reqwest::Method::POST,
            &format!("/api/v1/sessions/{session_id}/input"),
            ALICE_PHONE,
            "desk",
            Some(json!({"text": "hello"})),
        )
        .await;
    assert_eq!(status, 409, "{body}");
    let (_, devices) = h.get("/api/v1/account/devices", ALICE_PHONE, "desk").await;
    assert_eq!(devices["devices"][0]["online"], false);
}

#[tokio::test]
async fn revoked_tokens_close_open_sockets() {
    let h = harness().await;
    let mut agent = h.agent(ALICE, "desk").await;
    h.verifier.revoke(ALICE);
    let closed = tokio::time::timeout(WAIT, async {
        loop {
            match agent.socket.next().await {
                None | Some(Err(_)) | Some(Ok(Message::Close(_))) => break,
                _ => {}
            }
        }
    })
    .await;
    assert!(
        closed.is_ok(),
        "agent socket closes after its token is revoked"
    );
}

#[tokio::test]
async fn healthz_identifies_the_relay_and_its_issuer() {
    let h = harness().await;
    let health: Value = h
        .http
        .get(format!("{}/api/v1/healthz", h.base))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(health["server_kind"], "kode-relay");
    assert_eq!(health["issuer"], "https://issuer.example.com");
    assert_eq!(health["capabilities"], json!([kode_relay_protocol::FEATURE_PEER_LINK]));
}

#[tokio::test]
async fn healthz_declares_registered_mobile_session_capabilities() {
    use kode_relay_protocol::session_capability::*;
    use reqwest::{Method, StatusCode};

    let (h, _) = session_relay().await;
    let routes = [
        (QUEUE_EDIT, Method::PATCH, "/api/v1/sessions/1/queue/x"),
        (QUEUE_EDIT, Method::DELETE, "/api/v1/sessions/1/queue/x"),
        (
            QUEUE_STEER,
            Method::POST,
            "/api/v1/sessions/1/queue/x/steer",
        ),
        (INPUT_MODE, Method::POST, "/api/v1/sessions/1/input"),
        (
            WORKBENCH_BOTS,
            Method::GET,
            "/api/v1/messaging/workbench/bot-tasks",
        ),
        (
            SESSION_CURSOR,
            Method::GET,
            "/api/v1/messaging/sessions/1/cursor",
        ),
        (SESSION_DISPATCH_CREATE, Method::PUT, "/api/v1/sessions"),
    ];
    let mut expected = std::collections::BTreeSet::from([kode_relay_protocol::FEATURE_PEER_LINK]);
    for (capability, method, path) in routes {
        let status = h
            .http
            .request(method.clone(), format!("{}{path}", h.base))
            .json(&json!({}))
            .send()
            .await
            .unwrap()
            .status();
        assert!(
            status.is_client_error()
                && !matches!(
                    status,
                    StatusCode::NOT_FOUND | StatusCode::METHOD_NOT_ALLOWED
                ),
            "{capability}: {method} {path} returned {status}"
        );
        expected.insert(capability);
    }
    for path in ["/healthz", "/api/v1/healthz"] {
        let health: Value = h
            .http
            .get(format!("{}{path}", h.base))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(health["sessions"], true);
        let capabilities = health["capabilities"].as_array().unwrap();
        assert_eq!(capabilities.len(), expected.len());
        assert_eq!(
            capabilities
                .iter()
                .map(|cap| cap.as_str().unwrap())
                .collect::<std::collections::BTreeSet<_>>(),
            expected
        );
    }
}

#[tokio::test]
async fn sweeper_forgets_empty_tenants() {
    let h = harness().await;
    assert_eq!(h.get("/api/v1/account/devices", BOB, "none").await.0, 200);
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(
        h.state.tenant_count(),
        0,
        "a tenant without devices is dropped"
    );
}

async fn palmx_relay() -> (String, std::sync::Arc<crate::palmx::fake::FakeServices>) {
    let verifier = StaticVerifier::new([(ALICE.to_string(), "alice".to_string())]);
    let fake = std::sync::Arc::new(crate::palmx::fake::FakeServices::default());
    let palmx = crate::palmx::Palmx::new(
        "app_test".into(),
        "https://palm.example.com".into(),
        fake.clone(),
    );
    let state = RelayState::new(verifier, RelayTimings::default())
        .with_issuer("https://issuer.example.com")
        .with_palmx(palmx);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let router = build_router(state);
    tokio::spawn(async move { axum::serve(listener, router).await });
    (format!("http://{addr}"), fake)
}

const VERIFIER: &str = "verifier-0123456789-0123456789-0123456789-abc";

async fn post(base: &str, path: &str, token: Option<&str>, body: Value) -> (u16, Value) {
    let mut request = reqwest::Client::new()
        .post(format!("{base}{path}"))
        .json(&body);
    if let Some(token) = token {
        request = request.bearer_auth(token);
    }
    let response = request.send().await.unwrap();
    let status = response.status().as_u16();
    (status, response.json().await.unwrap_or(Value::Null))
}

#[tokio::test]
async fn palmx_signs_unbound_palms_into_their_own_account_and_bound_ones_into_the_owner() {
    let (base, fake) = palmx_relay().await;
    let health: Value = reqwest::get(format!("{base}/api/v1/healthz"))
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(health["login_methods"][0]["id"], "palmx");
    assert_eq!(health["login_methods"][0]["app_id"], "app_test");
    assert_eq!(health["login_methods"][1]["id"], "email");

    fake.issue("code-1", "open-palm");
    let (status, first) = post(
        &base,
        "/api/v1/auth/palmx",
        None,
        json!({"code": "code-1", "code_verifier": VERIFIER}),
    )
    .await;
    assert_eq!(status, 200, "{first}");
    let derived = crate::palmx::derived_uid("open-palm");
    assert_eq!(first["sub"], derived);
    assert_eq!(first["provider"], "palmx");

    // Codes are single-use.
    let (status, _) = post(
        &base,
        "/api/v1/auth/palmx",
        None,
        json!({"code": "code-1", "code_verifier": VERIFIER}),
    )
    .await;
    assert_eq!(status, 400);

    // Alice links the palm; the next palm sign-in lands in her account.
    fake.issue("code-2", "open-palm");
    let (status, linked) = post(
        &base,
        "/api/v1/auth/palmx/bind",
        Some(ALICE),
        json!({"code": "code-2", "code_verifier": VERIFIER}),
    )
    .await;
    assert_eq!(status, 200, "{linked}");
    fake.issue("code-3", "open-palm");
    let (_, second) = post(
        &base,
        "/api/v1/auth/palmx",
        None,
        json!({"code": "code-3", "code_verifier": VERIFIER}),
    )
    .await;
    assert_eq!(second["sub"], "alice");

    let logins: Value = reqwest::Client::new()
        .get(format!("{base}/api/v1/account/logins"))
        .bearer_auth(ALICE)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(logins["linked"], json!(["palmx"]));
}

#[tokio::test]
async fn palmx_binding_is_exclusive_authenticated_and_reversible() {
    let (base, fake) = palmx_relay().await;
    fake.bindings
        .lock()
        .insert("open-taken".into(), "someone-else".into());
    fake.issue("code-taken", "open-taken");
    let (status, _) = post(
        &base,
        "/api/v1/auth/palmx/bind",
        Some(ALICE),
        json!({"code": "code-taken", "code_verifier": VERIFIER}),
    )
    .await;
    assert_eq!(status, 409, "a palm linked elsewhere cannot be taken over");

    fake.issue("code-anon", "open-free");
    let (status, _) = post(
        &base,
        "/api/v1/auth/palmx/bind",
        None,
        json!({"code": "code-anon", "code_verifier": VERIFIER}),
    )
    .await;
    assert_eq!(status, 401, "binding needs the account's own token");
    assert!(
        fake.codes.lock().contains_key("code-anon"),
        "no exchange before authentication"
    );

    let (status, _) = post(
        &base,
        "/api/v1/auth/palmx",
        None,
        json!({"code": "x", "code_verifier": "short"}),
    )
    .await;
    assert_eq!(
        status, 400,
        "malformed verifier is rejected before calling PalmX"
    );

    fake.issue("code-own", "open-free");
    post(
        &base,
        "/api/v1/auth/palmx/bind",
        Some(ALICE),
        json!({"code": "code-own", "code_verifier": VERIFIER}),
    )
    .await;
    let status = reqwest::Client::new()
        .delete(format!("{base}/api/v1/auth/palmx/bind"))
        .bearer_auth(ALICE)
        .send()
        .await
        .unwrap()
        .status()
        .as_u16();
    assert_eq!(status, 200);
    fake.issue("code-after", "open-free");
    let (_, after) = post(
        &base,
        "/api/v1/auth/palmx",
        None,
        json!({"code": "code-after", "code_verifier": VERIFIER}),
    )
    .await;
    assert_eq!(
        after["sub"],
        crate::palmx::derived_uid("open-free"),
        "unbinding returns the palm to its own account"
    );
}

#[tokio::test]
async fn relays_without_palmx_hide_it_and_reject_its_routes() {
    let h = harness().await;
    let health: Value = reqwest::get(format!("{}/api/v1/healthz", h.base))
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(health["login_methods"], json!([{"id": "email"}]));
    let (status, _) = post(
        &h.base,
        "/api/v1/auth/palmx",
        None,
        json!({"code": "c", "code_verifier": VERIFIER}),
    )
    .await;
    assert_eq!(status, 404);
}

async fn palm_relay() -> (String, std::sync::Arc<crate::palm::fake::FakePalm>) {
    let verifier = StaticVerifier::new([
        (ALICE.to_string(), "alice".to_string()),
        (BOB.to_string(), "bob".to_string()),
    ]);
    let fake = std::sync::Arc::new(crate::palm::fake::FakePalm::default());
    let palm = crate::palm::Palm::new(
        "app_test".into(),
        "https://palm.example.com/palm/x/jssdk/loader/palm-mobile-manager.js".into(),
        fake.clone(),
    );
    let state = RelayState::new(verifier, RelayTimings::default())
        .with_issuer("https://issuer.example.com")
        .with_palm(palm);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let router = build_router(state);
    tokio::spawn(async move { axum::serve(listener, router).await });
    (format!("http://{addr}"), fake)
}

#[tokio::test]
async fn palm_scans_sign_into_the_matched_account_exactly_once() {
    let (base, fake) = palm_relay().await;
    let health: Value = reqwest::get(format!("{base}/api/v1/healthz"))
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(health["login_methods"][0]["id"], "palm");
    assert_eq!(health["login_methods"][0]["app_id"], "app_test");

    let page = reqwest::get(format!("{base}/palm/capture")).await.unwrap();
    let csp = page.headers()["content-security-policy"]
        .to_str()
        .unwrap()
        .to_string();
    assert!(csp.contains("https://palm.example.com"), "{csp}");
    let html = page.text().await.unwrap();
    assert!(html.contains("https://palm.example.com/palm/x/jssdk/loader/palm-mobile-manager.js"));
    assert!(html.contains(r#"name="referrer" content="no-referrer""#));
    assert!(html.contains(&format!(r#"http-equiv="Content-Security-Policy" content="{csp}""#)));

    fake.scan("sess-1", "alice");
    let (status, tokens) = post(
        &base,
        "/api/v1/auth/palm",
        None,
        json!({"session_id": "sess-1"}),
    )
    .await;
    assert_eq!(status, 200, "{tokens}");
    assert_eq!(tokens["sub"], "alice");
    assert_eq!(tokens["provider"], "palm");

    let (status, _) = post(
        &base,
        "/api/v1/auth/palm",
        None,
        json!({"session_id": "sess-1"}),
    )
    .await;
    assert_eq!(status, 409, "a palm session signs in once");
}

#[tokio::test]
async fn palm_rejects_sessions_that_do_not_prove_a_one_to_n_match() {
    let (base, fake) = palm_relay().await;
    let cases = [
        (
            "registered",
            crate::palm::PalmSession {
                user_id: "alice".into(),
                search_match: None,
                registration: true,
            },
        ),
        (
            "compare-miss",
            crate::palm::PalmSession {
                user_id: "alice".into(),
                search_match: Some(false),
                registration: false,
            },
        ),
        (
            "no-user",
            crate::palm::PalmSession {
                user_id: String::new(),
                search_match: Some(true),
                registration: false,
            },
        ),
        (
            "bad-id",
            crate::palm::PalmSession {
                user_id: "a/b".into(),
                search_match: Some(true),
                registration: false,
            },
        ),
    ];
    for (id, session) in cases {
        fake.sessions.lock().insert(id.into(), session);
        let (status, body) =
            post(&base, "/api/v1/auth/palm", None, json!({"session_id": id})).await;
        assert_eq!(status, 401, "{id}: {body}");
    }
    let (status, _) = post(
        &base,
        "/api/v1/auth/palm",
        None,
        json!({"session_id": "unknown"}),
    )
    .await;
    assert_eq!(status, 401);
    assert!(
        fake.claimed.lock().is_empty(),
        "rejected scans are never claimed"
    );
}

#[tokio::test]
async fn palm_enrolment_is_scoped_to_the_signed_in_account() {
    let (base, fake) = palm_relay().await;
    let (status, _) = post(&base, "/api/v1/palm/enroll_token", None, json!({})).await;
    assert_eq!(status, 401);
    let (status, body) = post(&base, "/api/v1/palm/enroll_token", Some(BOB), json!({})).await;
    assert_eq!(status, 200);
    assert_eq!(
        body["user_id"], "bob",
        "the token can only enrol the caller"
    );
    assert_eq!(*fake.tokens_for.lock(), ["bob"]);

    fake.enrolled.lock().insert("bob".into(), vec![2]);
    let client = reqwest::Client::new();
    let palm: Value = client
        .get(format!("{base}/api/v1/palm"))
        .bearer_auth(BOB)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(palm, json!({"enrolled": true, "sides": [2]}));
    let alice: Value = client
        .get(format!("{base}/api/v1/palm"))
        .bearer_auth(ALICE)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(alice["enrolled"], false);
    client
        .delete(format!("{base}/api/v1/palm"))
        .bearer_auth(BOB)
        .send()
        .await
        .unwrap();
    assert!(fake.enrolled.lock().get("bob").is_none());
}

#[tokio::test]
async fn phones_sign_waiting_desktops_in_and_tokens_are_released_once() {
    let (base, fake) = palm_relay().await;
    let (_, handoff) = post(&base, "/api/v1/auth/palm/handoff", None, json!({})).await;
    let id = handoff["handoff_id"].as_str().unwrap().to_string();
    let secret = handoff["secret"].as_str().unwrap().to_string();
    let poll = |secret: String| {
        let url = format!("{base}/api/v1/auth/palm/handoff/{id}?secret={secret}");
        async move {
            let response = reqwest::get(url).await.unwrap();
            (
                response.status().as_u16(),
                response.json::<Value>().await.unwrap_or(Value::Null),
            )
        }
    };
    assert_eq!(poll(secret.clone()).await.1["state"], "pending");
    assert_eq!(
        poll("wrong".into()).await.0,
        404,
        "the QR id alone cannot collect tokens"
    );

    fake.scan("sess-h", "alice");
    let (status, _) = post(
        &base,
        &format!("/api/v1/auth/palm/handoff/{id}/approve"),
        None,
        json!({"session_id": "sess-h"}),
    )
    .await;
    assert_eq!(status, 200);
    let (status, approved) = poll(secret.clone()).await;
    assert_eq!(status, 200);
    assert_eq!(approved["tokens"]["sub"], "alice");
    assert_eq!(poll(secret).await.0, 404, "tokens are handed out once");

    let (status, _) = post(
        &base,
        &format!("/api/v1/auth/palm/handoff/{id}/approve"),
        None,
        json!({"session_id": "sess-h"}),
    )
    .await;
    assert_eq!(status, 404);
}

#[tokio::test]
async fn palm_sign_up_creates_only_the_minted_account() {
    let (base, fake) = palm_relay().await;
    let (status, start) = post(&base, "/api/v1/auth/palm/register", None, json!({})).await;
    assert_eq!(status, 200, "{start}");
    let user = start["user_id"].as_str().unwrap().to_string();
    assert!(user.starts_with("pl_") && user.len() == 31, "{user}");
    assert_eq!(*fake.tokens_for.lock(), [user.clone()], "the token enrols only the minted id");
    let finish = |session: &str, secret: &str| {
        json!({"registration_id": start["registration_id"], "secret": secret, "session_id": session})
    };
    let secret = start["secret"].as_str().unwrap();

    // A scan that enrolled someone else, or recognised instead of enrolling.
    fake.enrol("other", "alice");
    fake.scan("search", &user);
    for session in ["other", "search"] {
        let (status, _) = post(&base, "/api/v1/auth/palm/register/finish", None, finish(session, secret)).await;
        assert_eq!(status, 401, "{session}");
    }
    fake.enrol("mine", &user);
    let (status, _) = post(&base, "/api/v1/auth/palm/register/finish", None, finish("mine", "wrong")).await;
    assert_eq!(status, 404, "the secret binds the sign-up to its starter");
    let (status, tokens) = post(&base, "/api/v1/auth/palm/register/finish", None, finish("mine", secret)).await;
    assert_eq!(status, 200, "{tokens}");
    assert_eq!(tokens["sub"], user.as_str());
    let (status, _) = post(&base, "/api/v1/auth/palm/register/finish", None, finish("mine", secret)).await;
    assert_eq!(status, 404, "a sign-up completes once");
}

#[tokio::test]
async fn palm_sign_ups_are_rate_limited() {
    let (base, _) = palm_relay().await;
    for _ in 0..10 {
        assert_eq!(post(&base, "/api/v1/auth/palm/register", None, json!({})).await.0, 200);
    }
    assert_eq!(post(&base, "/api/v1/auth/palm/register", None, json!({})).await.0, 429);
}

async fn post_as_device(base: &str, path: &str, device: &str, body: Value) -> (u16, Value) {
    let response = reqwest::Client::new()
        .post(format!("{base}{path}"))
        .header("x-device-id", device)
        .json(&body)
        .send()
        .await
        .unwrap();
    (
        response.status().as_u16(),
        response.json().await.unwrap_or(Value::Null),
    )
}

#[tokio::test]
async fn palm_sessions_belong_to_the_signing_in_device() {
    let (base, fake) = palm_relay().await;

    // Each client keeps one id; a second sign-in from the same phone reuses
    // it, a different install has its own.
    fake.scan("sess-a", "alice");
    let (status, _) = post_as_device(
        &base,
        "/api/v1/auth/palm",
        "phone-install-0001",
        json!({"session_id": "sess-a"}),
    )
    .await;
    assert_eq!(status, 200);

    // A phone approving a waiting desktop signs the *desktop* in.
    let (_, handoff) = post_as_device(
        &base,
        "/api/v1/auth/palm/handoff",
        "desktop-install-0001",
        json!({}),
    )
    .await;
    let id = handoff["handoff_id"].as_str().unwrap();
    fake.scan("sess-b", "alice");
    let (status, _) = post_as_device(
        &base,
        &format!("/api/v1/auth/palm/handoff/{id}/approve"),
        "phone-install-0001",
        json!({"session_id": "sess-b"}),
    )
    .await;
    assert_eq!(status, 200);

    // Old clients without the header (or with a malformed one) never share
    // an id, so they cannot evict each other.
    fake.scan("sess-c", "alice");
    fake.scan("sess-d", "alice");
    post(&base, "/api/v1/auth/palm", None, json!({"session_id": "sess-c"})).await;
    post_as_device(&base, "/api/v1/auth/palm", "bad id!", json!({"session_id": "sess-d"})).await;

    let devices = fake.devices.lock().clone();
    assert_eq!(devices[..2], ["phone-install-0001", "desktop-install-0001"]);
    assert_ne!(devices[2], devices[3]);
    assert!(devices[2..].iter().all(|id| id.len() == 36), "{devices:?}");
}

/// A palm relay that issues per-device sessions, plus a phone/desktop
/// harness over the same state.
async fn session_relay() -> (Harness, std::sync::Arc<crate::palm::fake::FakePalm>) {
    let verifier = StaticVerifier::new([(ALICE.to_string(), "alice".to_string())]);
    let fake = std::sync::Arc::new(crate::palm::fake::FakePalm::default());
    let palm = crate::palm::Palm::new(
        "app_test".into(),
        "https://palm.example.com/palm/x/jssdk/loader/palm-mobile-manager.js".into(),
        fake.clone(),
    );
    let sessions = crate::session::Sessions::new(
        b"test-session-secret-0123456789-0123456789",
        std::sync::Arc::new(crate::session::MemoryStore::default()),
    )
    .unwrap();
    let timings = RelayTimings {
        reverify_interval: Duration::from_millis(200),
        ..RelayTimings::default()
    };
    let state = RelayState::new(verifier.clone(), timings)
        .with_issuer("https://issuer.example.com")
        .with_palm(palm)
        .with_sessions(sessions);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let router = build_router(state.clone());
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    (
        Harness {
            base: format!("http://{addr}"),
            verifier,
            state,
            http: reqwest::Client::new(),
            server,
            sweeper: None,
        },
        fake,
    )
}

async fn palm_session(base: &str, fake: &crate::palm::fake::FakePalm, device: &str, name: &str) -> Value {
    let scan = format!("scan-{device}");
    fake.scan(&scan, "alice");
    let response = reqwest::Client::new()
        .post(format!("{base}/api/v1/auth/palm"))
        .header("x-device-id", device)
        .header("x-kode-session", "relay")
        .header("x-kode-device-name", name)
        .json(&json!({"session_id": scan}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status().as_u16(), 200);
    response.json().await.unwrap()
}

async fn refresh(base: &str, token: &str) -> (u16, Value) {
    post(base, "/api/v1/auth/token", None, json!({"refresh_token": token})).await
}

#[tokio::test]
async fn every_device_of_an_account_stays_signed_in_at_once() {
    let (h, fake) = session_relay().await;
    let health: Value = reqwest::get(format!("{}/api/v1/healthz", h.base)).await.unwrap().json().await.unwrap();
    assert_eq!(health["sessions"], true);

    let mac = palm_session(&h.base, &fake, "desktop-install-mac1", "Mac%20mini").await;
    let laptop = palm_session(&h.base, &fake, "desktop-install-mbp2", "MacBook").await;
    let phone = palm_session(&h.base, &fake, "phone-install-0001", "%E9%BB%91%E9%92%9B%E6%9C%BA").await;
    assert_eq!(mac["token_issuer"], "relay");
    assert_eq!(phone["sub"], "alice");

    // Both desktops connect; signing in the phone evicted neither.
    let _mac_agent = h.agent(mac["access_token"].as_str().unwrap(), "desktop-install-mac1").await;
    let _laptop_agent = h.agent(laptop["access_token"].as_str().unwrap(), "desktop-install-mbp2").await;
    for issued in [&mac, &laptop, &phone] {
        let (status, next) = refresh(&h.base, issued["refresh_token"].as_str().unwrap()).await;
        assert_eq!(status, 200, "{next}");
        assert_ne!(next["refresh_token"], issued["refresh_token"], "refresh tokens rotate");
    }

    // The phone sees and can open both desktops.
    let phone_token = phone["access_token"].as_str().unwrap();
    let (status, devices) = h.get("/api/v1/account/devices", phone_token, "x").await;
    assert_eq!(status, 200);
    let mut ids: Vec<_> = devices["devices"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|d| d["online"] == true)
        .map(|d| d["device_id"].as_str().unwrap().to_string())
        .collect();
    ids.sort();
    assert_eq!(ids, ["desktop-install-mac1", "desktop-install-mbp2"]);

    let (_, sessions) = h.get("/api/v1/account/sessions", phone_token, "x").await;
    let names: Vec<_> = sessions["sessions"].as_array().unwrap().iter().map(|s| s["device_name"].as_str().unwrap().to_string()).collect();
    assert_eq!(names.len(), 3);
    assert!(names.contains(&"黑钛机".to_string()) && names.contains(&"Mac mini".to_string()), "{names:?}");
    let current: Vec<_> = sessions["sessions"].as_array().unwrap().iter().filter(|s| s["current"] == true).collect();
    assert_eq!(current.len(), 1);
}

#[tokio::test]
async fn removing_a_device_signs_only_that_device_out() {
    let (h, fake) = session_relay().await;
    let mac = palm_session(&h.base, &fake, "desktop-install-mac1", "Mac").await;
    let phone = palm_session(&h.base, &fake, "phone-install-0001", "Phone").await;
    let mut agent = h.agent(mac["access_token"].as_str().unwrap(), "desktop-install-mac1").await;
    let phone_token = phone["access_token"].as_str().unwrap();

    let path = format!("/api/v1/account/sessions/{}", mac["session_id"].as_str().unwrap());
    let (status, _) = h.call(reqwest::Method::DELETE, &path, phone_token, "x", None).await;
    assert_eq!(status, 200);
    let closed = tokio::time::timeout(WAIT, async {
        loop {
            match agent.socket.next().await {
                None | Some(Err(_)) | Some(Ok(Message::Close(_))) => break,
                _ => {}
            }
        }
    })
    .await;
    assert!(closed.is_ok(), "the removed desktop's socket closes");
    assert_eq!(refresh(&h.base, mac["refresh_token"].as_str().unwrap()).await.0, 401);
    assert_eq!(h.get("/api/v1/account/devices", mac["access_token"].as_str().unwrap(), "x").await.0, 401);
    assert_eq!(h.get("/api/v1/account/devices", phone_token, "x").await.0, 200, "the phone stays in");
}

#[tokio::test]
async fn sessions_and_profiles_are_tenant_scoped() {
    let (h, fake) = session_relay().await;
    let alice = palm_session(&h.base, &fake, "phone-install-0001", "Phone").await;
    fake.scan("scan-bob", "bob");
    let (_, bob) = post_as_device_with(&h.base, "/api/v1/auth/palm", "desktop-install-bob1", json!({"session_id": "scan-bob"})).await;
    let bob_token = bob["access_token"].as_str().unwrap();
    let path = format!("/api/v1/account/sessions/{}", alice["session_id"].as_str().unwrap());
    let (status, _) = h.call(reqwest::Method::DELETE, &path, bob_token, "x", None).await;
    assert_eq!(status, 404, "another account's session cannot be removed");
    let (_, list) = h.get("/api/v1/account/sessions", bob_token, "x").await;
    assert_eq!(list["sessions"].as_array().unwrap().len(), 1);

    let alice_token = alice["access_token"].as_str().unwrap();
    let (status, profile) = h.call(reqwest::Method::PATCH, "/api/v1/account/profile", alice_token, "x", Some(json!({"name": " marx "}))).await;
    assert_eq!(status, 200);
    assert_eq!(profile["profile"]["name"], "marx");
    assert_eq!(h.get("/api/v1/account/profile", bob_token, "x").await.1["profile"]["name"], "");
    // Every later refresh carries the name set on another device.
    let (_, next) = refresh(&h.base, alice["refresh_token"].as_str().unwrap()).await;
    assert_eq!(next["profile"]["name"], "marx");
}

#[tokio::test]
async fn a_replayed_refresh_token_is_refused_by_name_and_ends_the_session() {
    let (h, fake) = session_relay().await;
    let phone = palm_session(&h.base, &fake, "phone-install-0001", "Phone").await;
    let first = phone["refresh_token"].as_str().unwrap();
    let (status, next) = refresh(&h.base, first).await;
    assert_eq!(status, 200);
    let newest = next["refresh_token"].as_str().unwrap();
    assert_eq!(refresh(&h.base, newest).await.0, 200);
    // Two generations back is a replay, whatever the timing.
    let (status, body) = refresh(&h.base, first).await;
    assert_eq!(status, 401);
    assert_eq!(body["error"], "refresh_replayed");
    // The session is gone, so its newest token is refused like any other.
    let (status, body) = refresh(&h.base, newest).await;
    assert_eq!(status, 401);
    assert_eq!(body["error"], "unauthorized");
}

async fn post_as_device_with(base: &str, path: &str, device: &str, body: Value) -> (u16, Value) {
    let response = reqwest::Client::new()
        .post(format!("{base}{path}"))
        .header("x-device-id", device)
        .header("x-kode-session", "relay")
        .json(&body)
        .send()
        .await
        .unwrap();
    (response.status().as_u16(), response.json().await.unwrap_or(Value::Null))
}

#[tokio::test]
async fn clients_without_session_support_keep_provider_tokens() {
    let (h, fake) = session_relay().await;
    fake.scan("scan-old", "alice");
    let (status, tokens) = post_as_device(&h.base, "/api/v1/auth/palm", "phone-install-0001", json!({"session_id": "scan-old"})).await;
    assert_eq!(status, 200);
    assert!(tokens.get("token_issuer").is_none(), "{tokens}");
    assert_eq!(tokens["refresh_token"], "r", "the provider refresh token, unchanged");
    // Provider tokens still authenticate relay calls.
    assert_eq!(h.get("/api/v1/account/devices", ALICE, "x").await.0, 200);
}

#[tokio::test]
async fn provider_sessions_migrate_through_exchange() {
    let (h, _) = session_relay().await;
    let response = reqwest::Client::new()
        .post(format!("{}/api/v1/auth/session", h.base))
        .header("x-device-id", "desktop-install-mac1")
        .header("x-kode-device-name", "Mac")
        .json(&json!({"provider_token": ALICE, "method": "email", "email": "a@example.com"}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status().as_u16(), 200);
    let issued: Value = response.json().await.unwrap();
    assert_eq!(issued["sub"], "alice");
    assert_eq!(issued["profile"]["email"], "a@example.com");
    let (status, _) = post(&h.base, "/api/v1/auth/session", None, json!({"provider_token": "forged"})).await;
    assert_eq!(status, 401);
    // A relay token is not a provider proof and cannot mint more sessions.
    let (status, _) = post(&h.base, "/api/v1/auth/session", None, json!({"provider_token": issued["access_token"]})).await;
    assert_eq!(status, 401);

    // Signing out ends only this session.
    let token = issued["access_token"].as_str().unwrap();
    assert_eq!(post(&h.base, "/api/v1/auth/signout", Some(token), json!({})).await.0, 200);
    assert_eq!(h.get("/api/v1/account/devices", token, "x").await.0, 401);
    assert_eq!(h.get("/api/v1/account/devices", ALICE, "x").await.0, 200);
}

#[tokio::test]
async fn a_handoff_session_belongs_to_the_waiting_desktop() {
    let (h, fake) = session_relay().await;
    let response = reqwest::Client::new()
        .post(format!("{}/api/v1/auth/palm/handoff", h.base))
        .header("x-device-id", "desktop-install-mac1")
        .header("x-kode-session", "relay")
        .header("x-kode-device-name", "Mac")
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    let handoff: Value = response.json().await.unwrap();
    fake.scan("scan-h", "alice");
    // The phone approving it does not ask for a session itself.
    let id = handoff["handoff_id"].as_str().unwrap();
    let (status, _) = post(&h.base, &format!("/api/v1/auth/palm/handoff/{id}/approve"), None, json!({"session_id": "scan-h"})).await;
    assert_eq!(status, 200);
    let polled: Value = reqwest::get(format!("{}/api/v1/auth/palm/handoff/{id}?secret={}", h.base, handoff["secret"].as_str().unwrap()))
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(polled["tokens"]["token_issuer"], "relay");
    let token = polled["tokens"]["access_token"].as_str().unwrap();
    let (_, sessions) = h.get("/api/v1/account/sessions", token, "x").await;
    assert_eq!(sessions["sessions"][0]["device_id"], "desktop-install-mac1");
    assert_eq!(sessions["sessions"][0]["device_name"], "Mac");
}

#[tokio::test]
async fn qr_handoff_requires_mobile_identity_and_collects_tokens_once() {
    let (relay, _) = session_relay().await;
    let uri = format!("{}/api/v1/auth/qr/handoff", relay.base);
    let invite: Value = relay.http.post(&uri)
        .json(&json!({"device_id":"qr-device","device_name":"Headless host"}))
        .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    let secret = invite["secret"].as_str().unwrap();
    let id = invite["handoff_id"].as_str().unwrap();
    assert!(!invite["qr_payload"].as_str().unwrap().contains(secret));
    let poll = format!("{uri}/{id}");
    let pending: Value = relay.http.get(&poll).query(&[("secret",secret)])
        .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(pending["status"], "pending");
    let approval = format!("{poll}/approve");
    let payload = json!({"code":invite["code"]});
    assert_eq!(relay.http.post(&approval).json(&payload).send().await.unwrap().status(), 401);
    assert_eq!(relay.http.post(&approval).bearer_auth(ALICE).json(&json!({"code":"wrong"}))
        .send().await.unwrap().status(), 401);
    let accepted: Value = relay.http.post(&approval).bearer_auth(ALICE).json(&payload)
        .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(accepted, json!({"ok":true,"device_id":"qr-device","device_name":"Headless host"}));
    assert_eq!(relay.http.get(&poll).query(&[("secret","wrong")]).send().await.unwrap().status(), 401);
    let tokens: Value = relay.http.get(&poll).query(&[("secret",secret)])
        .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(tokens["status"], "approved");
    assert_eq!(tokens["provider"], "qr");
    assert_eq!(tokens["user_id"], "alice");
    assert!(relay.state.verify(tokens["access_token"].as_str().unwrap()).await.is_ok());
    assert_eq!(relay.http.get(&poll).query(&[("secret",secret)]).send().await.unwrap().status(), 409);
}

#[tokio::test]
async fn memory_review_tunnels_to_the_selected_device_and_updates_its_viewer() {
    let relay = harness().await;
    let mut desktop = relay.agent(ALICE, "desk").await;
    let mut phone = relay.phone(ALICE_PHONE, "desk").await;
    desktop.expect_gate(true, json!([])).await;

    let base = relay.base.clone();
    let client = relay.http.clone();
    let review = tokio::spawn(async move {
        client.post(format!("{base}/api/v1/memory/pending/fact-id/review"))
            .bearer_auth(ALICE_PHONE).header("X-Kode-Device-Id", "desk")
            .json(&json!({"verdict":{"kind":"approve"}}))
            .send().await.unwrap().error_for_status().unwrap().json::<Value>().await.unwrap()
    });
    let request = desktop.frame().await;
    assert_eq!(request["type"], "setup.request");
    assert_eq!(request["kind"], "memory_review");
    assert_eq!(request["payload"], json!({"id":"fact-id","verdict":{"kind":"approve"}}));
    let result = json!({"outcome":"approved","author_energy":12,"remaining_pending":0});
    desktop.send(json!({"type":"setup.result","request_id":request["request_id"],
        "boot_id":"boot-1","status":200,"body":result})).await;
    assert_eq!(review.await.unwrap(), result);

    desktop.send(json!({"type":"event","boot_id":"boot-1","local_session_id":0,
        "event":{"type":"memory.pending","session_id":0,"ts":10,"payload":{"count":0}}})).await;
    let event = next_json(&mut phone).await;
    assert_eq!(event["type"], "memory.pending");
    assert_eq!(event["session_id"], 0);
    assert_eq!(event["payload"]["count"], 0);
}

#[tokio::test]
async fn bot_roster_tunnels_avatar_refs_to_the_selected_device() {
    let relay = harness().await;
    let mut desktop = relay.agent(ALICE, "desk").await;
    let _phone = relay.phone(ALICE_PHONE, "desk").await;
    desktop.expect_gate(true, json!([])).await;
    let call = tokio::spawn(async move {
        relay.get("/api/v1/messaging/workbench/bots", ALICE_PHONE, "desk").await
    });
    let req = desktop.frame().await;
    assert_eq!(req["type"], "setup.request");
    assert_eq!(req["kind"], "bot_roster");
    assert_eq!(req["payload"], json!({}));
    let body = json!({"revision":2,"bots":[{"id":"fox","avatar_image":{
        "id":"0123456789abcdef0123456789abcdef","mime":"image/png","size":68
    }}]});
    desktop.send(json!({"type":"setup.result","request_id":req["request_id"],
        "boot_id":"boot-1","status":200,"body":body})).await;
    assert_eq!(call.await.unwrap(), (200, body));
}

#[tokio::test]
async fn bot_tasks_and_cursors_tunnel_to_the_selected_device_and_push_board_updates() {
    let relay = harness().await;
    let mut desktop = relay.agent(ALICE, "desk").await;
    let mut phone = relay.phone(ALICE_PHONE, "desk").await;
    desktop.expect_gate(true, json!([])).await;

    // 1. GET /api/v1/messaging/workbench/watches
    let base = relay.base.clone();
    let client = relay.http.clone();
    let watches = tokio::spawn(async move {
        client
            .get(format!("{base}/api/v1/messaging/workbench/watches"))
            .bearer_auth(ALICE_PHONE)
            .header("X-Kode-Device", "desk")
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json::<Value>()
            .await
            .unwrap()
    });
    let req = desktop.frame().await;
    assert_eq!(req["type"], "setup.request");
    assert_eq!(req["kind"], "bot_watches");
    desktop
        .send(json!({
            "type": "setup.result",
            "request_id": req["request_id"],
            "boot_id": "boot-1",
            "status": 200,
            "body": {"revision": 3, "tasks": [{"id": "t1", "status": "needs_user"}]}
        }))
        .await;
    let board = watches.await.unwrap();
    assert_eq!(board["revision"], 3);
    assert_eq!(board["tasks"][0]["id"], "t1");

    // 2. POST /api/v1/messaging/workbench/bot-tasks
    let base = relay.base.clone();
    let client = relay.http.clone();
    let approve = tokio::spawn(async move {
        client
            .post(format!("{base}/api/v1/messaging/workbench/bot-tasks"))
            .bearer_auth(ALICE_PHONE)
            .header("X-Kode-Device", "desk")
            .json(&json!({"action": "approve", "id": "t1"}))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json::<Value>()
            .await
            .unwrap()
    });
    let req = desktop.frame().await;
    assert_eq!(req["kind"], "bot_tasks_change");
    assert_eq!(req["payload"], json!({"action": "approve", "id": "t1"}));
    desktop
        .send(json!({
            "type": "setup.result",
            "request_id": req["request_id"],
            "boot_id": "boot-1",
            "status": 200,
            "body": {"task": {"id": "t1", "status": "in_progress"}}
        }))
        .await;
    assert_eq!(approve.await.unwrap()["task"]["status"], "in_progress");

    // 3. POST /api/v1/messaging/sessions/:id/cursor
    let base = relay.base.clone();
    let client = relay.http.clone();
    let cursor = tokio::spawn(async move {
        client
            .post(format!("{base}/api/v1/messaging/sessions/sess-1/cursor"))
            .bearer_auth(ALICE_PHONE)
            .header("X-Kode-Device", "desk")
            .json(&json!({"seen": 42}))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json::<Value>()
            .await
            .unwrap()
    });
    let req = desktop.frame().await;
    assert_eq!(req["kind"], "session_cursor_advance");
    assert_eq!(
        req["payload"],
        json!({"session_id": "sess-1", "body": {"seen": 42}})
    );
    desktop
        .send(json!({
            "type": "setup.result",
            "request_id": req["request_id"],
            "boot_id": "boot-1",
            "status": 200,
            "body": {"session_id": "sess-1", "latest_seq": 42, "seen": 42, "noted": 0}
        }))
        .await;
    assert_eq!(cursor.await.unwrap()["seen"], 42);

    // 4. bot.board.updated global event forwards to the phone socket.
    desktop
        .send(json!({
            "type": "event",
            "boot_id": "boot-1",
            "local_session_id": 0,
            "event": {"type": "bot.board.updated", "session_id": 0, "ts": 11, "payload": {"revision": 4}}
        }))
        .await;
    let event = next_json(&mut phone).await;
    assert_eq!(event["type"], "bot.board.updated");
    assert_eq!(event["session_id"], 0);
    assert_eq!(event["payload"]["revision"], 4);
}

#[tokio::test]
async fn phone_socket_emits_stream_missed_with_snapshot_when_bus_lags() {
    let relay = harness().await;
    let mut agent = relay.agent(ALICE, "desk").await;
    let mut phone = relay.phone(ALICE_PHONE, "desk").await;
    agent.expect_gate(true, json!([session(7, "build")])).await;
    let created = next_json(&mut phone).await;
    assert_eq!(created["type"], "session.created");
    assert!(created["seq"].as_u64().unwrap() >= 1);

    // Flood the 512-item broadcast channel without reading from `phone`.
    {
        let tenant = relay.state.tenant_for("alice");
        let tenant = tenant.lock();
        let device = tenant.devices.get("desk").unwrap();
        for i in 0..700u64 {
            device.publish(kode_relay_protocol::CloudEnvelope::new(
                1,
                "message",
                json!({ "text": format!("burst-{i}") }),
                100 + i,
            ));
        }
    }

    // Drain until we observe `stream.missed` with fresh session snapshot.
    let mut missed_frame = None;
    for _ in 0..800 {
        let frame = next_json(&mut phone).await;
        if frame["type"] == kode_protocol::STREAM_MISSED_EVENT {
            missed_frame = Some(frame);
            break;
        }
    }
    let missed = missed_frame.expect("lagged mobile subscriber must receive stream.missed");
    assert!(missed["payload"]["missed_count"].as_u64().unwrap() > 0);
    let snapshot_seq = missed["payload"]["snapshot_seq"].as_u64().unwrap();
    assert!(snapshot_seq >= 700);
    let sessions = missed["payload"]["snapshot"]["sessions"].as_array().unwrap();
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0]["title"], "build");

    // Any live event after resync carries seq strictly above snapshot_seq.
    agent
        .send(json!({
            "type": "event",
            "boot_id": "boot-1",
            "local_session_id": 7,
            "event": {"session_id": 7, "ts": 9999, "type": "message", "payload": {"text": "after"}}
        }))
        .await;
    let after = next_json(&mut phone).await;
    assert_eq!(after["type"], "message");
    assert_eq!(after["payload"]["text"], "after");
    assert!(after["seq"].as_u64().unwrap() > snapshot_seq);
}

#[tokio::test]
async fn phone_socket_emits_stream_heartbeat_and_advertises_protocol_features() {
    let verifier = StaticVerifier::new([
        (ALICE.to_string(), "alice".to_string()),
        (ALICE_PHONE.to_string(), "alice".to_string()),
    ]);
    let timings = RelayTimings {
        heartbeat_interval: Duration::from_millis(80),
        reverify_interval: Duration::from_secs(60),
        ..RelayTimings::default()
    };
    let state = RelayState::new(verifier, timings);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let router = build_router(state.clone());
    tokio::spawn(async move { axum::serve(listener, router).await });

    let mut req = format!("ws://{addr}/api/v1/agent/ws?device_id=desk&name=Desk")
        .into_client_request()
        .unwrap();
    req.headers_mut()
        .insert("Authorization", HeaderValue::from_str(&format!("Bearer {ALICE}")).unwrap());
    let (mut agent_ws, _) = connect_async(req).await.unwrap();
    let server_hello = next_json(&mut agent_ws).await;
    assert_eq!(server_hello["type"], "server.hello");

    let mut req = format!("ws://{addr}/ws?device_id=desk")
        .into_client_request()
        .unwrap();
    req.headers_mut()
        .insert("Authorization", HeaderValue::from_str(&format!("Bearer {ALICE_PHONE}")).unwrap());
    let (mut phone_ws, _) = connect_async(req).await.unwrap();

    let hello = next_json(&mut phone_ws).await;
    assert_eq!(hello["type"], "connection.hello");
    assert_eq!(hello["payload"]["protocol_generation"], kode_protocol::PROTOCOL_GENERATION);
    let features = hello["payload"]["protocol_features"].as_array().unwrap();
    assert!(features.iter().any(|v| v == kode_protocol::FEATURE_STREAM_HEARTBEAT));
    assert!(features.iter().any(|v| v == kode_protocol::FEATURE_STREAM_MISSED));

    let hb = next_json(&mut phone_ws).await;
    assert_eq!(hb["type"], kode_protocol::STREAM_HEARTBEAT_EVENT);
    assert!(hb["payload"]["seq"].is_u64());
    assert!(hb["payload"]["ts"].is_u64());
}

#[tokio::test]
async fn phone_hello_advertises_canonical_handshake_and_legacy_aliases() {
    use kode_protocol::{
        FEATURE_SEQ_HISTORY, FEATURE_STREAM_HEARTBEAT, FEATURE_STREAM_MISSED, PROTOCOL_GENERATION,
        PROTOCOL_NAME,
    };

    let h = harness().await;
    let _agent = h.agent(ALICE, "desk").await;
    // Advance the relay-local cursor before the phone subscribes so the
    // advertised cursor and hello seq are observably non-zero.
    {
        let tenant = h.state.tenant_for("alice");
        let tenant = tenant.lock();
        let device = tenant.devices.get("desk").unwrap();
        for i in 0..3u64 {
            device.publish(kode_relay_protocol::CloudEnvelope::new(
                0,
                "message",
                json!({ "text": format!("burst-{i}") }),
                100 + i,
            ));
        }
    }

    let mut phone = h.connect("/ws?device_id=desk", ALICE_PHONE).await.unwrap();
    let hello = next_json(&mut phone).await;
    assert_eq!(hello["type"], "connection.hello");
    let payload = &hello["payload"];
    assert_eq!(payload["protocol"], PROTOCOL_NAME);
    assert_eq!(payload["protocol_version"], 1);
    assert_eq!(payload["protocol_generation"], PROTOCOL_GENERATION);
    assert_eq!(payload["server_kind"], "kode-relay");
    assert_eq!(payload["server_version"], env!("CARGO_PKG_VERSION"));
    assert_eq!(hello["seq"], 3);
    assert_eq!(hello["seq"], payload["event_cursor"]);
    let features = payload["features"].as_array().expect("features");
    let capabilities = payload["capabilities"].as_array().expect("capabilities");
    let legacy = payload["protocol_features"]
        .as_array()
        .expect("protocol_features");
    for feature in [
        FEATURE_STREAM_HEARTBEAT,
        FEATURE_STREAM_MISSED,
        FEATURE_SEQ_HISTORY,
    ] {
        assert!(
            features.iter().any(|v| v == feature),
            "missing feature {feature}"
        );
        assert!(
            capabilities.iter().any(|v| v == feature),
            "missing capability {feature}"
        );
        assert!(
            legacy.iter().any(|v| v == feature),
            "missing legacy feature {feature}"
        );
    }
    // Old wire fields stay intact.
    assert_eq!(payload["device_id"], "desk");
    assert_eq!(payload["scopes"], json!(crate::mobile::SCOPES));
    assert_eq!(payload["desktop_online"], true);
    assert_eq!(payload["event_seq"], 3);
}

#[tokio::test]
async fn desktop_event_seq_reaches_phone_as_upstream_seq() {
    let h = harness().await;
    let mut agent = h.agent(ALICE, "desk").await;
    let mut phone = h.phone(ALICE_PHONE, "desk").await;
    agent.expect_gate(true, json!([session(7, "build")])).await;
    let created = next_json(&mut phone).await;
    assert_eq!(created["type"], "session.created");
    let cloud_id = created["session_id"].as_i64().unwrap();
    let created_seq = created["seq"].as_u64().unwrap();

    agent
        .send(json!({
            "type": "event",
            "boot_id": "boot-1",
            "local_session_id": 7,
            "event": {"protocol_version": "v1", "schema_version": 1, "seq": 4242,
                      "session_id": 7, "ts": 10, "type": "message", "payload": {"text": "sequenced"}}
        }))
        .await;
    let delivered = next_json(&mut phone).await;
    assert_eq!(delivered["type"], "message");
    assert_eq!(delivered["payload"]["text"], "sequenced");
    assert_eq!(delivered["session_id"], cloud_id);
    assert_eq!(delivered["upstream_seq"], 4242);
    let relay_seq = delivered["seq"].as_u64().expect("relay-local seq");
    assert!(relay_seq > created_seq);
    assert_ne!(relay_seq, 4242, "desktop seq must not become the relay seq");

    // A legacy desktop event without `seq` still streams, with no upstream_seq.
    agent
        .send(json!({
            "type": "event",
            "boot_id": "boot-1",
            "local_session_id": 7,
            "event": {"session_id": 7, "ts": 11, "type": "message", "payload": {"text": "legacy"}}
        }))
        .await;
    let legacy = next_json(&mut phone).await;
    assert_eq!(legacy["type"], "message");
    assert_eq!(legacy["payload"]["text"], "legacy");
    assert!(legacy.get("upstream_seq").is_none());
    assert!(legacy["seq"].as_u64().unwrap() > relay_seq);
}

#[tokio::test]
async fn pa_offline_routes_preserve_account_boundaries_and_idempotency() {
    let h = harness_with_db(Some(std::path::Path::new(":memory:"))).await;
    let body = json!({"text": "Review the plan", "client_msg_id": "client-1"});
    let url = format!("{}/api/v1/pa/messages", h.base);
    let first = h.http.post(&url).bearer_auth(ALICE_PHONE).json(&body).send().await.unwrap();
    assert_eq!(first.status(), 202);
    let first: Value = first.json().await.unwrap();
    let replay = h.http.post(&url).bearer_auth(ALICE).json(&body).send().await.unwrap();
    assert_eq!(replay.status(), 202);
    let replay: Value = replay.json().await.unwrap();
    assert_eq!(first["message_id"], replay["message_id"]);
    assert_eq!(first["status"], "queued_offline");

    for (token, expected) in [(ALICE, 1), (BOB, 0)] {
        let state: Value = h.http.get(format!("{}/api/v1/pa/state", h.base))
            .bearer_auth(token).send().await.unwrap().error_for_status().unwrap()
            .json().await.unwrap();
        assert_eq!(state["pending_inbox_count"], expected);
    }

    let profile = format!("{}/api/v1/pa/profile", h.base);
    let patch = json!({"expected_version": 0, "taste_slots": {"code_style": "Use helpers"}});
    let result = h.http.put(&profile).bearer_auth(ALICE).json(&patch).send().await.unwrap();
    assert_eq!(result.status(), 200);
    let stale = h.http.put(&profile).bearer_auth(ALICE).json(&patch).send().await.unwrap();
    assert_eq!(stale.status(), 409);
    let foreign: Value = h.http.get(&profile).bearer_auth(BOB).send().await.unwrap()
        .error_for_status().unwrap().json().await.unwrap();
    assert_eq!(foreign["taste_slots"]["code_style"], "");
}

#[tokio::test]
async fn pa_summary_capability_requires_an_enabled_state_store() {
    for enabled in [false, true] {
        let path = enabled.then(|| std::path::Path::new(":memory:"));
        let h = harness_with_db(path).await;
        let health: Value = h.http.get(format!("{}/healthz", h.base)).send().await.unwrap()
            .error_for_status().unwrap().json().await.unwrap();
        for feature in [
            kode_relay_protocol::FEATURE_DEVICE_SUMMARY,
            kode_relay_protocol::FEATURE_PA_PARTNER_COMMS,
            kode_relay_protocol::FEATURE_PA_CONFIG,
            kode_relay_protocol::FEATURE_PA_GIT,
            kode_relay_protocol::FEATURE_PA_REFLECTIONS,
            kode_relay_protocol::FEATURE_PA_SESSION_ROTATE,
        ] {
            let advertised = health["capabilities"].as_array().unwrap().iter()
                .any(|item| item == feature);
            assert_eq!(advertised, enabled, "{feature}");
        }
        let status = h.http.get(format!("{}/api/v1/pa/state", h.base))
            .bearer_auth(ALICE).send().await.unwrap().status();
        assert_eq!(status.as_u16(), if enabled { 200 } else { 503 });
        let status = h.http.post(format!("{}/api/v1/pa/threads/rotate", h.base))
            .bearer_auth(ALICE).json(&json!({})).send().await.unwrap().status();
        assert_eq!(status.as_u16(), if enabled { 409 } else { 503 });
    }
}

#[tokio::test]
async fn pa_post_waits_for_ack_and_returns_the_routable_session() {
    let h = harness_with_db(Some(std::path::Path::new(":memory:"))).await;
    let mut host = h.agent(ALICE, "desktop").await;
    host.send(json!({
        "type": "hello", "boot_id": "pa-boot", "sessions": [],
        "capabilities": [kode_relay_protocol::FEATURE_DEVICE_SUMMARY, kode_relay_protocol::FEATURE_PA_HOST]
    })).await;
    host.send(json!({
        "type": "pa.device_summary", "device_id": "desktop", "online": true,
        "workspaces": [], "partner_tasks": []
    })).await;
    let lease = host.frame().await;
    assert_eq!(lease["type"], "pa.lease_granted");
    let send = h.call(reqwest::Method::POST, "/api/v1/pa/messages", ALICE_PHONE, "desktop",
        Some(json!({"text": "Start", "client_msg_id": "pa-1", "backend_key": "codex", "model": "test-model", "reasoning_effort": "high"})));
    let acknowledge = async {
        let mut grant = host.frame().await;
        if grant["type"] == "binding.changed" {
            grant = host.frame().await;
        }
        assert_eq!(grant["type"], "pa.lease_granted");
        let item = &grant["pending_inbox"][0];
        assert_eq!(item["model"], "test-model");
        assert_eq!(item["backend_key"], "codex");
        assert_eq!(item["reasoning_effort"], "high");
        host.send(json!({
            "type": "pa.inbox_ack", "pa_epoch": grant["pa_epoch"],
            "message_ids": [item["message_id"]], "active_session_id": "1099511628000",
            "active_session": {"id": 1099511628000u64, "status": "busy", "title": "PA"}
        })).await;
    };
    let ((status, receipt), ()) = tokio::join!(send, acknowledge);
    assert_eq!(status, 200);
    let id = receipt["session_id"].as_str().expect("Relay session ID");
    assert_ne!(id, "1099511628000");
    let (_, state) = h.get("/api/v1/pa/state", ALICE_PHONE, "desktop").await;
    assert_eq!(state["pa_state"]["active_session_cursor"], id);
    assert_eq!(state["pending_inbox_count"], 0);
    let (status, session) = h.get(&format!("/api/v1/sessions/{id}"), ALICE_PHONE, "desktop").await;
    assert_eq!(status, 200);
    assert_eq!(session["title"], "PA");
    let (status, next) = h.call(reqwest::Method::POST, "/api/v1/pa/messages", ALICE_PHONE, "desktop",
        Some(json!({"text": "Continue", "client_msg_id": "pa-2"}))).await;
    assert_eq!(status, 200);
    assert_eq!(next["session_id"], id);
}

#[tokio::test]
async fn pa_document_mirror_is_monotonic_and_account_scoped() {
    let h = harness_with_db(Some(std::path::Path::new(":memory:"))).await;
    let health: Value = h.http.get(format!("{}/api/v1/healthz", h.base)).send().await.unwrap()
        .error_for_status().unwrap().json().await.unwrap();
    assert!(health["capabilities"].as_array().unwrap().contains(&json!("pa.config.v1")));
    let url = format!("{}/api/v1/pa/document-sync", h.base);
    let wallpaper = json!({"id":"0123456789abcdef0123456789abcdef","mime":"image/webp"});
    for version in [5, 1] {
        let row = json!({"config":{"version":version, "reflection_cron":"0 23 * * *","reflection_enabled":true,
            "name":"Nova","avatar":"gallery/Kode娘","background_display":"still",
            "background_image":wallpaper, "sop_rules_count":3}});
        let response: Value = h.http.post(&url).bearer_auth(ALICE).json(&row).send().await.unwrap()
            .error_for_status().unwrap().json().await.unwrap();
        assert_eq!(response["config"]["version"],5);
    }
    let get = format!("{}/api/v1/pa/config", h.base);
    let local:Value = h.http.get(&get).bearer_auth(ALICE_PHONE).send().await.unwrap()
        .error_for_status().unwrap().json().await.unwrap();
    assert_eq!(local["version"],5);
    let (_, state) = h.get("/api/v1/pa/state", ALICE_PHONE, "desktop").await;
    // Every identity key the mobile DTO parses must survive both projections.
    for key in ["name", "avatar", "avatar_image", "background_display", "background_image", "sop_rules_count"] {
        assert_eq!(state["pa_state"][key], local[key], "{key} in pa_state");
        assert_eq!(state[key], local[key], "{key} at top level");
    }
    assert_eq!(local["background_image"], wallpaper);
    assert_eq!(local["sop_rules_count"], 3);

    // A custom uploaded portrait and a wallpaper switch travel through the
    // same mirror, so the phone never falls back to "Kira"/starburst/blank.
    let custom = json!({"id":"abcdef0123456789abcdef0123456789","mime":"image/png"});
    let row = json!({"config":{"version":6,"base_version":5,"reflection_cron":"0 23 * * *","reflection_enabled":true,
        "name":"智姬","avatar":"data:image/png;base64,YQ==","avatar_image":custom,
        "background_display":"off","background_image":null,"sop_rules_count":3}});
    let response: Value = h.http.post(&url).bearer_auth(ALICE).json(&row).send().await.unwrap()
        .error_for_status().unwrap().json().await.unwrap();
    assert_eq!(response["config"]["version"], 6);
    let updated: Value = h.http.get(&get).bearer_auth(ALICE_PHONE).send().await.unwrap()
        .error_for_status().unwrap().json().await.unwrap();
    assert_eq!(updated["name"], "智姬");
    assert_eq!(updated["avatar_image"], custom);
    assert_eq!(updated["background_display"], "off");
    assert!(updated["background_image"].is_null());
    let (_, state) = h.get("/api/v1/pa/state", ALICE_PHONE, "desktop").await;
    assert_eq!(state["name"], "智姬");
    assert_eq!(state["pa_state"]["avatar_image"], custom);
    assert_eq!(state["pa_state"]["background_display"], "off");
    assert!(state["background_image"].is_null());

    assert_eq!(h.http.get(&get).bearer_auth(BOB).send().await.unwrap().status(),503);
    let invalid = json!({"files/AGENT.md":{"version":6,"content":"","sha256":"bad"}});
    assert_eq!(h.http.post(&url).bearer_auth(ALICE).json(&invalid).send().await.unwrap().status(),400);
}

#[tokio::test]
async fn activity_tunnels_to_selected_device_and_invalidates_inbox() {
    let relay = harness().await;
    let mut desktop = relay.agent(ALICE, "desk").await;
    let mut phone = relay.phone(ALICE_PHONE, "desk").await;
    desktop.expect_gate(true, json!([])).await;
    for kind in ["activity.list","activity.act"] {
        let client=relay.http.clone();
        let url=format!("{}/api/v1/activity",relay.base);
        let response=tokio::spawn(async move {
            let request=if kind=="activity.list"{client.get(format!("{url}?scope=pa"))}else{
                client.post(format!("{url}/act")).json(&json!({"action":"complete","entity_key":"task:1"}))
            };
            request.bearer_auth(ALICE_PHONE).header("X-Kode-Device","desk").send().await.unwrap()
        });
        let req=desktop.frame().await;
        assert_eq!(req["kind"],kind);
        desktop.send(json!({"type":"setup.result","request_id":req["request_id"],"boot_id":"boot-1","status":200,"body":{"ok":true}})).await;
        assert_eq!(response.await.unwrap().status(),200);
    }
    desktop.send(json!({"type":"event","boot_id":"boot-1","local_session_id":0,"event":{"type":"activity.updated","session_id":0,"ts":11,"payload":{}}})).await;
    assert_eq!(next_json(&mut phone).await["type"],"activity.updated");
}

#[tokio::test]
async fn pa_state_defaults_unseeded_name_to_kira() {
    let h = harness_with_db(Some(std::path::Path::new(":memory:"))).await;
    let (status, state) = h.get("/api/v1/pa/state", ALICE_PHONE, "desktop").await;
    assert_eq!(status, 200);
    assert_eq!(state["name"], "Kira");
    assert_eq!(state["pa_state"]["name"], "Kira");
}
