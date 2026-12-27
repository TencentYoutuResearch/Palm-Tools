//! Two real bridges (messaging hub + cloud agent) talking through an in-memory
//! account relay over `peer.link.v1`. The B side reaches the relay through a
//! TCP proxy the test can sever, which is how a real network drop looks.
use super::{model::*, Config, Hub};
use crate::cloud_sync::CloudSyncManager;
use futures_util::{SinkExt, StreamExt};
use kode_relay::{build_router, identity::StaticVerifier, RelayState, RelayTimings};
use serde_json::{json, Value};
use std::{future::Future, net::SocketAddr, sync::Arc, time::Duration};
use tokio_tungstenite::tungstenite::{client::IntoClientRequest, Message as WsMessage};

const ALICE: &str = "tok-alice";
const MALLORY: &str = "tok-mallory";

async fn eventually<F, Fut>(what: &str, mut check: F)
where
    F: FnMut() -> Fut,
    Fut: Future<Output = bool>,
{
    for _ in 0..300 {
        if check().await {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("timed out waiting for {what}");
}

async fn relay() -> String {
    let verifier = StaticVerifier::new([
        (ALICE.to_string(), "alice".to_string()),
        (MALLORY.to_string(), "mallory".to_string()),
    ]);
    let state = RelayState::new(verifier, RelayTimings::default());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let router = build_router(state);
    tokio::spawn(async move { axum::serve(listener, router).await });
    base
}

/// Forwards TCP to `target`; `sever()` drops every live connection.
struct Proxy {
    url: String,
    sever: tokio::sync::watch::Sender<u64>,
}
impl Proxy {
    async fn start(target: &str) -> Self {
        let target: SocketAddr = target.trim_start_matches("http://").parse().unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let (sever, cut) = tokio::sync::watch::channel(0u64);
        tokio::spawn(async move {
            while let Ok((mut inbound, _)) = listener.accept().await {
                let mut cut = cut.clone();
                // Only a later `sever()` ends this connection.
                cut.borrow_and_update();
                tokio::spawn(async move {
                    let Ok(mut outbound) = tokio::net::TcpStream::connect(target).await else {
                        return;
                    };
                    tokio::select! {
                        _ = tokio::io::copy_bidirectional(&mut inbound, &mut outbound) => {}
                        _ = cut.changed() => {}
                    }
                });
            }
        });
        Self { url, sever }
    }
    fn sever(&self) {
        self.sever.send_modify(|n| *n += 1);
    }
}

struct Node {
    hub: Arc<Hub>,
    _ctx: Arc<crate::Ctx>,
    _cloud: CloudSyncManager,
    _dir: tempfile::TempDir,
}

/// One bridge: a messaging hub with a registered `worker` session and a cloud
/// agent signed in to the relay under `device_id`.
async fn node(node_id: &str, device_id: &str, relay: &str, extra_sessions: usize) -> Node {
    let dir = tempfile::tempdir().unwrap();
    let ctx = crate::build_test_ctx(
        kode_core::config::Config::default(),
        format!("{node_id}-admin"),
    );
    let hub = Hub::open(
        Config {
            node_id: node_id.into(),
            database: dir.path().join("messages.sqlite"),
            peers: vec![],
        },
        &ctx,
    )
    .unwrap();
    hub.store
        .register(RegisterRequest {
            session_id: "worker".into(),
            title: "Worker".into(),
            runtime: "dsh".into(),
            owner_token: None,
        })
        .unwrap();
    for id in 0..extra_sessions {
        hub.store.register(RegisterRequest {
            session_id: format!("history-{id}"),
            title: "Previous conversation ".repeat(12),
            runtime: "dsh".into(),
            owner_token: None,
        }).unwrap();
    }
    super::relay_link::spawn_supervisor(&hub, ctx.peer_relay.clone());
    let config = dir.path().join("cloud-sync.json");
    std::fs::write(
        &config,
        json!({
            "installation_id": device_id,
            "active_backend_id": "acct",
            "backends": [{
                "id": "acct", "name": "Account", "server_url": relay, "kind": "account_relay",
                "account": {
                    "issuer": "https://id.example.com", "email": "a@example.com", "user_id": "alice",
                    "access_token": ALICE, "refresh_token": "r", "expires_at": crate::now_ms() + 3_600_000
                }
            }]
        })
        .to_string(),
    )
    .unwrap();
    std::env::set_var("KODE_CLOUD_SYNC_CONFIG", &config);
    let cloud = CloudSyncManager::new(ctx.clone());
    std::env::remove_var("KODE_CLOUD_SYNC_CONFIG");
    cloud.start_saved();
    Node {
        hub,
        _ctx: ctx,
        _cloud: cloud,
        _dir: dir,
    }
}

fn request(target: &str, key: &str, content: &str, reply: Option<String>) -> SendRequest {
    SendRequest {
        relation: None,
        source: None,
        target: Address {
            node_id: target.into(),
            session_id: "worker".into(),
        },
        content: content.into(),
        title: Some("Cloud fixture".into()),
        idempotency_key: key.into(),
        in_reply_to: reply,
        interrupt: true,
        ttl_seconds: 600,
    }
}

fn status(hub: &Hub, id: &str) -> Option<Status> {
    hub.store.get(id).unwrap().map(|m| m.status)
}

/// A raw agent socket, used to act as an impersonating or outdated device.
struct RawAgent(
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
);
impl RawAgent {
    async fn connect(relay: &str, device: &str, token: &str, hello: Value) -> Self {
        let url = format!(
            "{}/api/v1/agent/ws?device_id={device}&name={device}",
            relay.replacen("http", "ws", 1)
        );
        let mut request = url.into_client_request().unwrap();
        request
            .headers_mut()
            .insert("authorization", format!("Bearer {token}").parse().unwrap());
        let (mut ws, _) = tokio_tungstenite::connect_async(request).await.unwrap();
        ws.send(WsMessage::Text(hello.to_string())).await.unwrap();
        Self(ws)
    }
    async fn send(&mut self, frame: Value) {
        self.0
            .send(WsMessage::Text(frame.to_string()))
            .await
            .unwrap();
    }
    /// Next frame matching `pick`, or `None` after `wait`.
    async fn expect(&mut self, wait: Duration, pick: impl Fn(&Value) -> bool) -> Option<Value> {
        let deadline = tokio::time::Instant::now() + wait;
        loop {
            let next = tokio::time::timeout_at(deadline, self.0.next())
                .await
                .ok()??
                .ok()?;
            let WsMessage::Text(text) = next else {
                continue;
            };
            let frame: Value = serde_json::from_str(&text).unwrap();
            if pick(&frame) {
                return Some(frame);
            }
        }
    }
}

fn peer_hello(channel: &str, node_id: &str) -> Value {
    json!({
        "type": "peer", "to_device": "dev-a", "channel": channel, "seq": 1,
        "data": json!({"type": "hello", "node_id": node_id, "version": 2}).to_string(),
    })
}

#[tokio::test]
async fn cloud_peers_exchange_requests_and_replies_across_a_relay_drop() {
    let relay = relay().await;
    let proxy = Proxy::start(&relay).await;
    let a = node("node-a", "dev-a", &relay, 0).await;
    let b = node("node-b", "dev-b", &proxy.url, 900).await;
    eventually("both cloud routes", || async {
        a.hub
            .cloud_routes()
            .iter()
            .any(|p| p.node_id == "node-b" && p.online)
            && b.hub
                .cloud_routes()
                .iter()
                .any(|p| p.node_id == "node-a" && p.online)
    })
    .await;
    // The hub's node id, not the cloud device id, is the messaging address.
    assert_eq!(a.hub.cloud_routes()[0].device_id, "dev-b");
    assert!(a.hub.routable("node-b"));

    // A → B, then B answers on the same request with in_reply_to.
    let request_a = a
        .hub
        .send(
            "worker",
            request("node-b", "cloud-request", "Review the relay fixture", None),
        )
        .unwrap();
    assert_eq!(request_a.status, Status::Queued);
    eventually("delivery to B", || async {
        status(&b.hub, &request_a.id) == Some(Status::Received)
    })
    .await;
    eventually("delivered receipt on A", || async {
        status(&a.hub, &request_a.id) == Some(Status::Received)
    })
    .await;
    let claimed = b.hub.claim("worker").unwrap();
    assert_eq!(claimed.len(), 1);
    assert_eq!(claimed[0].content, "Review the relay fixture");
    eventually("read receipt on A", || async {
        status(&a.hub, &request_a.id) == Some(Status::Delivering)
    })
    .await;
    let reply = b
        .hub
        .send(
            "worker",
            request(
                "node-a",
                "cloud-reply",
                "状态：完成 fixture reviewed",
                Some(request_a.id.clone()),
            ),
        )
        .unwrap();
    eventually("reply on A", || async {
        status(&a.hub, &reply.id) == Some(Status::Received)
    })
    .await;
    let answered = a.hub.store.reply_to(&request_a.id).unwrap().unwrap();
    assert_eq!(answered.id, reply.id);
    assert_eq!(
        answered.source,
        Address {
            node_id: "node-b".into(),
            session_id: "worker".into()
        }
    );

    // B's network drops: A sees it offline, queues new work, and the link
    // replays it after B reconnects without re-delivering earlier messages.
    proxy.sever();
    eventually("B offline on A", || async {
        a.hub
            .cloud_routes()
            .iter()
            .any(|p| p.node_id == "node-b" && !p.online)
    })
    .await;
    let queued = a
        .hub
        .send(
            "worker",
            request("node-b", "cloud-after-drop", "Queued while offline", None),
        )
        .unwrap();
    assert_eq!(status(&a.hub, &queued.id), Some(Status::Queued));
    eventually("redelivery after reconnect", || async {
        status(&b.hub, &queued.id) == Some(Status::Received)
    })
    .await;
    eventually("receipt after reconnect", || async {
        status(&a.hub, &queued.id) == Some(Status::Received)
    })
    .await;
    // A retried send with the same key is the same message.
    let again = a
        .hub
        .send(
            "worker",
            request("node-b", "cloud-after-drop", "Queued while offline", None),
        )
        .unwrap();
    assert_eq!(again.id, queued.id);
    tokio::time::sleep(Duration::from_millis(300)).await;
    let rows = b.hub.store.messages().unwrap();
    for id in [&request_a.id, &queued.id, &reply.id] {
        assert_eq!(
            rows.iter().filter(|m| &m.id == id).count(),
            1,
            "{id} stored once on B"
        );
    }
    // The already claimed request was not handed to the runtime again.
    assert_eq!(status(&b.hub, &request_a.id), Some(Status::Delivering));
    let next = b.hub.claim("worker").unwrap();
    assert_eq!(
        next.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
        [queued.id.as_str()]
    );

    // Impersonation: a same-account device announcing `node-evil` cannot open
    // a link as `node-b`; the same device speaking as itself is answered.
    let mut evil = RawAgent::connect(
        &relay,
        "dev-0",
        ALICE,
        json!({
            "type": "hello", "boot_id": "evil", "sessions": [],
            "capabilities": ["peer.link.v1"], "messaging_node_id": "node-evil",
        }),
    )
    .await;
    eventually("evil route on A", || async {
        a.hub
            .cloud_routes()
            .iter()
            .any(|p| p.node_id == "node-evil")
    })
    .await;
    evil.send(peer_hello("m.forged", "node-b")).await;
    let forged = evil
        .expect(Duration::from_millis(800), |f| {
            f["type"] == "peer" && f["channel"] == "m.forged"
        })
        .await;
    assert!(
        forged.is_none(),
        "a hello naming another node id is refused: {forged:?}"
    );
    evil.send(peer_hello("m.honest", "node-evil")).await;
    let answer = evil
        .expect(Duration::from_secs(5), |f| {
            f["type"] == "peer" && f["channel"] == "m.honest"
        })
        .await
        .expect("an honest hello gets the accepting hello");
    let answer: Value = serde_json::from_str(answer["data"].as_str().unwrap()).unwrap();
    assert_eq!(answer["node_id"], "node-a");

    // An outdated desktop never declares `peer.link.v1`: it has no route,
    // sends to it are refused, and forwarded frames bounce as unsupported.
    let _old = RawAgent::connect(
        &relay,
        "dev-old",
        ALICE,
        json!({
            "type": "hello", "boot_id": "old", "sessions": [], "capabilities": ["inventory.v1"],
        }),
    )
    .await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(!a.hub.routable("dev-old"));
    let refused = a
        .hub
        .send("worker", request("dev-old", "legacy-target", "hello", None))
        .unwrap_err();
    assert!(refused.to_string().contains("unknown peer"), "{refused}");
    evil.send(json!({"type": "peer", "to_device": "dev-old", "channel": "m.legacy", "seq": 9, "data": "x"})).await;
    let bounced = evil
        .expect(Duration::from_secs(5), |f| f["type"] == "peer.unsupported")
        .await
        .expect("unsupported target is reported to the sender");
    assert_eq!(bounced["to_device"], "dev-old");
    assert_eq!(bounced["seq"], 9);

    // Another account never sees, nor reaches, alice's devices.
    let mut mallory = RawAgent::connect(&relay, "dev-m", MALLORY, json!({
        "type": "hello", "boot_id": "m", "sessions": [], "capabilities": ["peer.link.v1"], "messaging_node_id": "node-m",
    }))
    .await;
    let leaked = mallory
        .expect(Duration::from_millis(500), |f| f["type"] == "peer.state")
        .await;
    assert!(leaked.is_none(), "cross-tenant presence leaked: {leaked:?}");
    mallory.send(peer_hello("m.cross", "node-m")).await;
    let bounced = mallory
        .expect(Duration::from_millis(500), |f| {
            f["type"].as_str().is_some_and(|t| t.starts_with("peer"))
        })
        .await;
    assert!(
        bounced.is_none(),
        "cross-tenant frame produced a reply: {bounced:?}"
    );
    assert!(!a.hub.routable("node-m"));

    a.hub.shutdown();
    b.hub.shutdown();
}

/// A cloud node's session streams to the local bridge over the relay viewer
/// socket: only that session's semantic events arrive, as SSE, without any
/// history polling.
#[tokio::test]
async fn cloud_session_events_stream_through_the_relay_viewer_socket() {
    let relay = relay().await;
    let a = node("node-a", "dev-a", &relay, 0).await;
    let mut remote = RawAgent::connect(
        &relay,
        "dev-r",
        ALICE,
        json!({
            "type": "hello", "boot_id": "boot-r", "sessions": [], "capabilities": ["inventory.v1"],
        }),
    )
    .await;
    let session = |local: u64| json!({"local_id": local, "dto": {"id": local, "status": "idle", "title": format!("s{local}"), "backend_key": "codex"}});
    let event = |local: u64, text: &str| {
        json!({
            "type": "event", "boot_id": "boot-r", "local_session_id": local,
            "event": {"session_id": local, "ts": crate::now_ms(), "type": "message", "payload": {"role": "assistant", "text": text}},
        })
    };
    // The remote desktop answers every viewer gate with its snapshot and
    // streams turn events once the test asks for them.
    let (say, mut said) = tokio::sync::mpsc::unbounded_channel::<Vec<Value>>();
    tokio::spawn(async move {
        loop {
            tokio::select! {
                frame = remote.expect(Duration::from_secs(30), |f| f["sync_enabled"] == true) => {
                    if frame.is_none() { break }
                    remote.send(json!({"type": "hello", "boot_id": "boot-r", "sessions": [session(7), session(8)]})).await;
                }
                frames = said.recv() => {
                    let Some(frames) = frames else { break };
                    for frame in frames { remote.send(frame).await; }
                }
            }
        }
    });
    eventually("cloud stream endpoint", || async {
        matches!(
            crate::node_directory::stream_endpoint(&a._ctx, "dev-r").await,
            Some(crate::node_directory::StreamEndpoint::Relay { .. })
        )
    })
    .await;
    // The device route can appear before the relay processes its session snapshot.
    let http = reqwest::Client::new();
    let cloud_id = tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            let listed: Value = http
                .get(format!("{relay}/api/v1/sessions"))
                .bearer_auth(ALICE)
                .header("X-Kode-Device", "dev-r")
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            if let Some(id) = listed["sessions"]
                .as_array()
                .unwrap()
                .iter()
                .find(|s| s["title"] == "s7")
                .and_then(|s| s["id"].as_i64())
            {
                break id;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("cloud id for s7");

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let bridge = format!("http://{}", listener.local_addr().unwrap());
    let router = crate::node_ws::router(a._ctx.clone());
    tokio::spawn(async move { axum::serve(listener, router).await });
    let mut response = http
        .get(format!(
            "{bridge}/api/v1/nodes/dev-r/sessions/{cloud_id}/stream"
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    assert!(response.headers()["content-type"]
        .to_str()
        .unwrap()
        .starts_with("text/event-stream"));
    // Give the upstream viewer socket a moment to subscribe, then stream.
    tokio::time::sleep(Duration::from_millis(300)).await;
    say.send(vec![event(8, "other session"), event(7, "正在分析 relay")])
        .unwrap();
    let mut body = String::new();
    while !body.contains("正在分析 relay") {
        let chunk = tokio::time::timeout(Duration::from_secs(10), response.chunk())
            .await
            .expect("streamed event")
            .unwrap()
            .unwrap();
        body.push_str(&String::from_utf8_lossy(&chunk));
    }
    assert!(
        !body.contains("other session"),
        "only the requested session streams: {body}"
    );
    let data = body
        .lines()
        .find(|l| l.starts_with("data:") && l.contains("正在分析"))
        .unwrap();
    let event: Value = serde_json::from_str(data.trim_start_matches("data:").trim()).unwrap();
    assert_eq!(event["type"], "message");
    assert_eq!(event["session_id"], cloud_id);
    assert_eq!(event["payload"]["role"], "assistant");

    // A session id that is not numeric cannot address a cloud row.
    let bad = http
        .get(format!("{bridge}/api/v1/nodes/dev-r/sessions/abc/stream"))
        .send()
        .await
        .unwrap();
    assert_eq!(bad.status(), 400);
    a.hub.shutdown();
}

/// A direct peer streams from its own bridge `/ws` with the link token; the
/// local bridge forwards that session only and drops byte frames.
#[tokio::test]
async fn direct_peer_session_events_stream_from_the_remote_bridge_bus() {
    const LINK: &str = "direct-stream-fixture-link-token-0123456789";
    let upstream = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", upstream.local_addr().unwrap());
    let (seen, mut seen_rx) = tokio::sync::mpsc::unbounded_channel::<String>();
    tokio::spawn(async move {
        let (stream, _) = upstream.accept().await.unwrap();
        let mut path = String::new();
        let mut ws = tokio_tungstenite::accept_hdr_async(
            stream,
            |request: &tokio_tungstenite::tungstenite::handshake::server::Request, response| {
                path = request.uri().to_string();
                Ok(response)
            },
        )
        .await
        .unwrap();
        seen.send(path).unwrap();
        for (session, kind, text) in [
            (3, "pty_bytes", "raw"),
            (4, "message", "elsewhere"),
            (3, "message", "direct streamed"),
        ] {
            let frame = json!({"seq": 1, "ts": 1, "session_id": session, "type": kind, "payload": {"role": "assistant", "text": text}});
            ws.send(WsMessage::Text(frame.to_string())).await.unwrap();
        }
        tokio::time::sleep(Duration::from_secs(5)).await;
    });
    let dir = tempfile::tempdir().unwrap();
    let ctx = crate::build_test_ctx(kode_core::config::Config::default(), "direct-admin".into());
    let hub = Hub::open(
        Config {
            node_id: "node-local".into(),
            database: dir.path().join("messages.sqlite"),
            peers: vec![super::Peer {
                node_id: "node-d".into(),
                link_token: LINK.into(),
                url: Some(format!("{url}/")),
                ssh: None,
            }],
        },
        &ctx,
    )
    .unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let bridge = format!("http://{}", listener.local_addr().unwrap());
    let router = crate::node_ws::router(ctx.clone());
    tokio::spawn(async move { axum::serve(listener, router).await });
    let mut response = reqwest::get(format!("{bridge}/api/v1/nodes/node-d/sessions/3/stream"))
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(seen_rx.recv().await.unwrap(), format!("/ws?token={LINK}"));
    let mut body = String::new();
    while !body.contains("direct streamed") {
        let chunk = tokio::time::timeout(Duration::from_secs(10), response.chunk())
            .await
            .expect("streamed event")
            .unwrap()
            .unwrap();
        body.push_str(&String::from_utf8_lossy(&chunk));
    }
    assert!(
        !body.contains("elsewhere") && !body.contains("raw"),
        "{body}"
    );
    hub.shutdown();
}
