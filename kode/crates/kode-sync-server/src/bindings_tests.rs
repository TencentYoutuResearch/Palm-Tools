//! Pairing scope, binding lifetime, desktop revocation and retention, over
//! the real HTTP and WebSocket transports.
use super::bindings::SweepReport;
use super::*;
use tokio_tungstenite::tungstenite::{client::IntoClientRequest, http::HeaderValue, Message};

const READ: [&str; 2] = ["sessions.read", "sessions.content.read"];

type Socket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

struct Harness {
    _dir: tempfile::TempDir,
    state: ServerState,
    origin: String,
    server: tokio::task::JoinHandle<()>,
    device_id: String,
    device_token: String,
}

impl Harness {
    /// A server with one registered desktop and no binding.
    async fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let state = ServerState::open(ServerConfig {
            database_path: dir.path().join("sync.db"),
            public_url: origin.clone(),
        })
        .unwrap();
        let router = build_router(state.clone());
        let server = tokio::spawn(async move {
            axum::serve(listener, router).await.unwrap();
        });
        let registration: Value = Self::client()
            .post(format!("{origin}/api/v1/devices/register"))
            .json(&json!({"installation_id":"install-1","name":"Test Mac"}))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        Self {
            device_id: registration["device_id"].as_str().unwrap().into(),
            device_token: registration["device_token"].as_str().unwrap().into(),
            _dir: dir,
            state,
            origin,
            server,
        }
    }

    fn client() -> reqwest::Client {
        reqwest::Client::builder()
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap()
    }

    fn url(&self, path: &str) -> String {
        format!("{}{path}", self.origin)
    }

    /// Connects the desktop's agent socket and reads its server hello.
    async fn agent(&self) -> Socket {
        let mut request = self
            .url(&format!("/api/v1/agent/ws?device_id={}", self.device_id))
            .replace("http://", "ws://")
            .into_client_request()
            .unwrap();
        request.headers_mut().insert(
            "Authorization",
            HeaderValue::from_str(&format!("Bearer {}", self.device_token)).unwrap(),
        );
        let (mut socket, _) = tokio_tungstenite::connect_async(request).await.unwrap();
        next_frame(&mut socket).await;
        socket
    }

    /// A phone's event socket, past its hello.
    async fn phone_socket(&self, token: &str) -> Socket {
        let mut request = self
            .url("/ws")
            .replace("http://", "ws://")
            .into_client_request()
            .unwrap();
        request.headers_mut().insert(
            "Authorization",
            HeaderValue::from_str(&format!("Bearer {token}")).unwrap(),
        );
        let (mut socket, _) = tokio_tungstenite::connect_async(request).await.unwrap();
        assert_eq!(next_frame(&mut socket).await["type"], "connection.hello");
        socket
    }

    async fn create_code(&self, scopes: Value) -> Value {
        Self::client()
            .post(self.url(&format!("/api/v1/devices/{}/pairings", self.device_id)))
            .bearer_auth(&self.device_token)
            .json(&json!({"scopes": scopes}))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap()
    }

    fn claim(&self, code: &Value, phone: &str) -> reqwest::RequestBuilder {
        Self::client()
            .post(self.url(&format!(
                "/api/v1/pairings/{}/claim",
                code["pairing_id"].as_str().unwrap()
            )))
            .json(&json!({"secret": code["secret"], "mobile_name": phone}))
    }

    /// Creates a pairing code and claims it, as a phone does.
    async fn pair(&self, scopes: Value, phone: &str) -> Value {
        let code = self.create_code(scopes).await;
        self.claim(&code, phone)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap()
    }

    fn insert_binding(&self, id: &str, token: &str, scopes: &[&str], expires_at: Option<i64>) {
        self.state
            .inner
            .db
            .lock()
            .execute(
                "INSERT INTO bindings(id,device_id,mobile_name,token_hash,scopes_json,created_at,expires_at)
                 VALUES(?1,?2,?3,?4,?5,1,?6)",
                params![
                    id,
                    self.device_id,
                    id,
                    token_hash(token),
                    serde_json::to_string(scopes).unwrap(),
                    expires_at
                ],
            )
            .unwrap();
    }

    fn count(&self, table: &str) -> i64 {
        self.state
            .inner
            .db
            .lock()
            .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                row.get(0)
            })
            .unwrap()
    }

    /// Database bytes still holding data: every page not on the freelist.
    fn live_bytes(&self) -> u64 {
        let db = self.state.inner.db.lock();
        let pragma = |name: &str| -> i64 {
            db.query_row(&format!("PRAGMA {name}"), [], |row| row.get(0))
                .unwrap()
        };
        (pragma("page_count") - pragma("freelist_count")) as u64 * pragma("page_size") as u64
    }
}

impl Drop for Harness {
    fn drop(&mut self) {
        self.server.abort();
    }
}

async fn next_frame(socket: &mut Socket) -> Value {
    serde_json::from_str(
        tokio::time::timeout(Duration::from_secs(3), socket.next())
            .await
            .expect("socket frame timeout")
            .unwrap()
            .unwrap()
            .to_text()
            .unwrap(),
    )
    .unwrap()
}

/// The next setup request the desktop receives.
async fn next_setup(socket: &mut Socket) -> Value {
    let frame = next_frame(socket).await;
    assert_eq!(frame["type"], "setup.request", "{frame}");
    frame
}

async fn reply_setup(socket: &mut Socket, request: &Value, body: Value) {
    socket
        .send(Message::Text(
            json!({"type":"setup.result","request_id":request["request_id"],"boot_id":"boot","status":200,"body":body})
                .to_string(),
        ))
        .await
        .unwrap();
}

fn token(claim: &Value) -> &str {
    claim["access_token"].as_str().unwrap()
}

#[tokio::test]
async fn claim_issues_exactly_the_scopes_of_its_pairing_code() {
    let h = Harness::new().await;
    let claim = h.pair(json!(["sessions.read"]), "Reader phone").await;
    assert_eq!(claim["scopes"], json!(["sessions.read"]));
    assert!(claim["expires_at"].as_u64().unwrap() > now_ms());
    let token = token(&claim);
    let client = Harness::client();

    assert_eq!(
        client
            .get(h.url("/api/v1/sessions"))
            .bearer_auth(token)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    // Reading content, sending input and reaching another Worker each need a
    // scope this phone was never given.
    for (method, path, scope) in [
        (
            reqwest::Method::GET,
            "/api/v1/sessions/1/history",
            "sessions.content.read",
        ),
        (
            reqwest::Method::POST,
            "/api/v1/sessions/1/input",
            "sessions.send",
        ),
    ] {
        let response = client
            .request(method, h.url(path))
            .bearer_auth(token)
            .json(&json!({"text":"hi"}))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN, "{path}");
        let detail = response.json::<Value>().await.unwrap()["detail"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(detail.contains(scope), "{detail}");
    }
    let other_worker = client
        .get(h.url("/api/v1/sessions"))
        .bearer_auth(token)
        .header(WORKER_HEADER, "dev_other")
        .send()
        .await
        .unwrap();
    assert_eq!(other_worker.status(), StatusCode::FORBIDDEN);
    assert!(matches!(
        h.state.mobile_auth(token, "workers.monitor"),
        Err(ApiError::Forbidden(_))
    ));
    // The code remembers what was asked of it, and so does the binding.
    let code = h
        .create_code(json!(["sessions.read", "sessions.send"]))
        .await;
    let code_id = code["pairing_id"].as_str().unwrap().to_string();
    assert_eq!(
        h.state
            .inner
            .db
            .lock()
            .query_row(
                "SELECT scopes_json FROM pairings WHERE id=?1",
                [code_id],
                |row| row.get::<_, String>(0)
            )
            .unwrap(),
        r#"["sessions.read","sessions.send"]"#
    );
    let second = h
        .claim(&code, "Second phone")
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(second["scopes"], json!(["sessions.read", "sessions.send"]));
}

#[tokio::test]
async fn pairing_code_without_scopes_grants_the_phone_scopes() {
    let h = Harness::new().await;
    let claim = h.pair(json!([]), "Plain phone").await;
    assert_eq!(claim["scopes"], json!(MOBILE_SCOPES));
    assert!(matches!(
        h.state.mobile_auth(token(&claim), "workers.monitor"),
        Err(ApiError::Forbidden(_))
    ));
    let stored: String = h
        .state
        .inner
        .db
        .lock()
        .query_row("SELECT scopes_json FROM pairings", [], |row| row.get(0))
        .unwrap();
    assert_eq!(stored, json!(MOBILE_SCOPES).to_string());
    // A scope this server does not know is refused, not silently dropped.
    let unknown = Harness::client()
        .post(h.url(&format!("/api/v1/devices/{}/pairings", h.device_id)))
        .bearer_auth(&h.device_token)
        .json(&json!({"scopes":["sessions.read","devices.admin"]}))
        .send()
        .await
        .unwrap();
    assert_eq!(unknown.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn read_only_binding_cannot_write_bot_tasks_or_advance_a_cursor() {
    let h = Harness::new().await;
    h.insert_binding("reader", "reader-token", &READ, None);
    let mut agent = h.agent().await;
    let client = Harness::client();

    // Every write is refused before the desktop hears about it.
    for (method, path, body) in [
        (
            reqwest::Method::POST,
            "/api/v1/messaging/workbench/bot-tasks",
            json!({"action":"trust_category_l3","id":"proposal-1"}),
        ),
        (
            reqwest::Method::POST,
            "/api/v1/messaging/sessions/s1/cursor",
            json!({"seq":9}),
        ),
        (
            reqwest::Method::POST,
            "/api/v1/memory/pending/1/review",
            json!({"verdict":"approve"}),
        ),
        (
            reqwest::Method::POST,
            "/api/v1/attachments",
            json!({"upload_id":"u","name":"a.txt","size":5,"offset":0,"data":"YQ=="}),
        ),
    ] {
        let response = client
            .request(method.clone(), h.url(path))
            .bearer_auth("reader-token")
            .json(&body)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN, "{method} {path}");
    }
    assert!(
        tokio::time::timeout(Duration::from_millis(300), agent.next())
            .await
            .is_err()
    );

    // Reading the board and the cursor still reaches the desktop.
    for (path, kind, body) in [
        (
            "/api/v1/messaging/workbench/bot-tasks",
            "bot_tasks_list",
            json!({"items":[]}),
        ),
        (
            "/api/v1/messaging/sessions/s1/cursor",
            "session_cursor_get",
            json!({"seen":0}),
        ),
    ] {
        let call = tokio::spawn({
            let client = client.clone();
            let url = h.url(path);
            async move {
                client
                    .get(url)
                    .bearer_auth("reader-token")
                    .send()
                    .await
                    .unwrap()
            }
        });
        let request = next_setup(&mut agent).await;
        assert_eq!(request["kind"], kind);
        reply_setup(&mut agent, &request, body).await;
        assert_eq!(call.await.unwrap().status(), StatusCode::OK);
    }

    // A binding that may send gets its change through to the desktop.
    h.state
        .inner
        .db
        .lock()
        .execute(
            "UPDATE bindings SET scopes_json=?1 WHERE id='reader'",
            [serde_json::to_string(&MONITOR_SCOPES).unwrap()],
        )
        .unwrap();
    let call = tokio::spawn({
        let client = client.clone();
        let url = h.url("/api/v1/messaging/workbench/bot-tasks");
        async move {
            client
                .post(url)
                .bearer_auth("reader-token")
                .json(&json!({"action":"trust_category_l3","id":"proposal-1"}))
                .send()
                .await
                .unwrap()
        }
    });
    let request = next_setup(&mut agent).await;
    assert_eq!(
        request["kind"],
        kode_relay_protocol::SETUP_KIND_BOT_TASKS_CHANGE
    );
    assert_eq!(request["payload"], json!({"action":"trust_category_l3","id":"proposal-1"}));
    reply_setup(&mut agent, &request, json!({
        "task":{"id":"proposal-1","kind":"proposal","status":"done",
            "payload":{"proposal":{"trust_level":"L3"}}}
    })).await;
    assert_eq!(call.await.unwrap().status(), StatusCode::OK);
}

#[test]
fn every_setup_kind_has_a_scope_and_every_write_needs_sessions_send() {
    use kode_relay_protocol as protocol;
    let read = "sessions.content.read";
    let send = "sessions.send";
    let table: [(&str, &str); 19] = [
        ("backends", read),
        ("models", read),
        ("directories", read),
        (protocol::SETUP_KIND_IMAGE, read),
        (protocol::SETUP_KIND_HISTORY, read),
        (protocol::SETUP_KIND_FILE_PREVIEW, read),
        (protocol::SETUP_KIND_MODEL_QUOTA, read),
        (protocol::SETUP_KIND_MEMORY_PENDING, read),
        (protocol::SETUP_KIND_MEMORY_SEARCH, read),
        (protocol::SETUP_KIND_MEMORY_RECENT, read),
        (protocol::SETUP_KIND_BOT_ROSTER, read),
        (protocol::SETUP_KIND_BOT_WATCHES, read),
        (protocol::SETUP_KIND_BOT_TASKS_LIST, read),
        (protocol::SETUP_KIND_SESSION_CURSOR_GET, read),
        ("create_session", send),
        (protocol::SETUP_KIND_ATTACHMENT, send),
        (protocol::SETUP_KIND_MEMORY_REVIEW, send),
        (protocol::SETUP_KIND_BOT_TASKS_CHANGE, send),
        (protocol::SETUP_KIND_SESSION_CURSOR_ADVANCE, send),
    ];
    for (kind, scope) in table {
        assert_eq!(mobile_setup::setup_scope(kind), scope, "{kind}");
    }
    // A kind this server does not know needs the write scope.
    assert_eq!(mobile_setup::setup_scope("something_new"), send);

    // A kind added to the shared protocol must be classified here. Reading
    // the protocol's own source keeps this list from falling behind it.
    let source = include_str!("../../kode-relay-protocol/src/lib.rs");
    let declared: Vec<&str> = source
        .lines()
        .filter_map(|line| line.trim().strip_prefix("pub const SETUP_KIND_"))
        .filter_map(|rest| {
            rest.split_once('"')
                .map(|(_, value)| value.split_once('"').unwrap().0)
        })
        .collect();
    assert!(declared.len() >= 14, "{declared:?}");
    for kind in declared {
        assert!(
            table.iter().any(|(known, _)| *known == kind),
            "setup kind {kind} has no scope rule"
        );
    }
}

#[tokio::test]
async fn expired_binding_is_refused_and_cannot_rotate() {
    let h = Harness::new().await;
    h.insert_binding("stale", "stale-token", &READ, Some(now_ms() as i64 - 1));
    let client = Harness::client();
    for (method, path) in [
        (reqwest::Method::GET, "/api/v1/sessions"),
        (reqwest::Method::GET, "/api/v1/bindings/current"),
        (reqwest::Method::POST, "/api/v1/auth/token"),
    ] {
        let response = client
            .request(method, h.url(path))
            .bearer_auth("stale-token")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED, "{path}");
        assert_eq!(
            response.json::<Value>().await.unwrap()["error"],
            "token_expired"
        );
    }
    // It no longer keeps the desktop in "a phone is listening" mode.
    assert!(!h.state.sync_enabled(&h.device_id).unwrap());
    assert_eq!(h.state.binding_count(&h.device_id).unwrap(), 0);
}

#[tokio::test]
async fn rotation_replaces_the_secret_and_extends_the_binding() {
    let h = Harness::new().await;
    let claim = h.pair(json!(["sessions.read"]), "Phone").await;
    let first = token(&claim).to_string();
    let client = Harness::client();
    let before: Value = client
        .get(h.url("/api/v1/bindings/current"))
        .bearer_auth(&first)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(before["scopes"], json!(["sessions.read"]));
    assert_eq!(before["mobile_name"], "Phone");
    assert_eq!(before["expires_at"], claim["expires_at"]);

    // Near the end of its life the phone rotates; the lifetime starts over.
    let old_expiry = now_ms() + 60_000;
    h.state
        .inner
        .db
        .lock()
        .execute(
            "UPDATE bindings SET expires_at=?1",
            [old_expiry as i64],
        )
        .unwrap();
    let rotated: Value = client
        .post(h.url("/api/v1/auth/token"))
        .bearer_auth(&first)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let second = rotated["access_token"].as_str().unwrap();
    assert_ne!(second, first);
    assert!(rotated["expires_at"].as_u64().unwrap() > old_expiry);
    assert_eq!(rotated["scopes"], json!(["sessions.read"]));
    // A copy of the old secret is worthless from this moment on.
    assert_eq!(
        client
            .get(h.url("/api/v1/bindings/current"))
            .bearer_auth(&first)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    let after: Value = client
        .get(h.url("/api/v1/bindings/current"))
        .bearer_auth(second)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(after["binding_id"], before["binding_id"]);
    assert_eq!(after["expires_at"], rotated["expires_at"]);
    assert_eq!(h.count("bindings"), 1);

    // A desktop monitor binding is the desktop's to manage, not a phone's.
    let monitor: Value = client
        .post(h.url(&format!("/api/v1/devices/{}/monitor-binding", h.device_id)))
        .bearer_auth(&h.device_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let refused = client
        .post(h.url("/api/v1/auth/token"))
        .bearer_auth(monitor["access_token"].as_str().unwrap())
        .send()
        .await
        .unwrap();
    assert_eq!(refused.status(), StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn desktop_lists_and_revokes_one_phone() {
    let h = Harness::new().await;
    let mut agent = h.agent().await;
    let lost = h.pair(json!(MOBILE_SCOPES), "Lost phone").await;
    let kept = h.pair(json!(MOBILE_SCOPES), "Kept phone").await;
    assert_eq!(next_frame(&mut agent).await["type"], "pairing.bound");
    assert_eq!(next_frame(&mut agent).await["type"], "pairing.bound");
    let client = Harness::client();
    let path = format!("/api/v1/devices/{}/bindings", h.device_id);

    // Only this desktop's own bearer may list or revoke its bindings.
    for bearer in [token(&lost), "kdev_not_a_device_token"] {
        assert_eq!(
            client
                .get(h.url(&path))
                .bearer_auth(bearer)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::UNAUTHORIZED
        );
    }

    let listed: Value = client
        .get(h.url(&path))
        .bearer_auth(&h.device_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let phones = listed["bindings"].as_array().unwrap();
    assert_eq!(phones.len(), 2);
    let lost_row = phones.iter().find(|phone| phone["mobile_name"] == "Lost phone").unwrap();
    let kept_row = phones.iter().find(|phone| phone["mobile_name"] == "Kept phone").unwrap();
    assert_eq!(lost_row["kind"], "mobile");
    assert_eq!(lost_row["scopes"], json!(MOBILE_SCOPES));
    assert!(lost_row["last_used_at"].as_i64().is_some());
    let lost_id = lost_row["binding_id"].as_str().unwrap().to_string();
    let kept_id = kept_row["binding_id"].as_str().unwrap();

    let mut kept_socket = h.phone_socket(token(&kept)).await;
    assert_eq!(
        client
            .delete(h.url(&format!("{path}/{lost_id}")))
            .bearer_auth(&h.device_token)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        client
            .get(h.url("/api/v1/sessions"))
            .bearer_auth(token(&lost))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        client
            .get(h.url("/api/v1/sessions"))
            .bearer_auth(token(&kept))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    // The desktop learns the new count, and stays synced to the other phone.
    let changed = next_frame(&mut agent).await;
    assert_eq!(changed["type"], "binding.changed");
    assert_eq!(changed["binding_count"], 1);
    assert_eq!(changed["sync_enabled"], true);
    // The other phone is told which binding ended and keeps its own socket.
    let revoked = next_frame(&mut kept_socket).await;
    assert_eq!(revoked["type"], "binding.revoked");
    assert_eq!(revoked["payload"]["binding_id"], lost_id);
    kept_socket
        .send(Message::Text(json!({"type":"ping"}).to_string()))
        .await
        .unwrap();
    assert_eq!(next_frame(&mut kept_socket).await["type"], "pong");

    let remaining: Value = client
        .get(h.url(&path))
        .bearer_auth(&h.device_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(remaining["bindings"].as_array().unwrap().len(), 1);
    assert_eq!(remaining["bindings"][0]["binding_id"], kept_id);
    // Revoking what is already gone is a miss, not a success.
    assert_eq!(
        client
            .delete(h.url(&format!("{path}/{lost_id}")))
            .bearer_auth(&h.device_token)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    // A binding of another desktop cannot be reached through this one.
    assert_eq!(
        client
            .delete(h.url(&format!("{path}/desktop-monitor-none")))
            .bearer_auth(&h.device_token)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
}

#[tokio::test]
async fn pairing_is_refused_once_a_desktop_reaches_its_limit_of_phones() {
    let h = Harness::new().await;
    h.state.inner.policy.lock().max_bindings = 3;
    h.pair(json!(["sessions.read"]), "One").await;
    h.pair(json!(["sessions.read"]), "Two").await;
    let client = Harness::client();
    // A code created while there was still room.
    let code = h.create_code(json!(["sessions.read"])).await;
    h.state.inner.policy.lock().max_bindings = 2;

    // The limit holds where the binding is written, so a code created before
    // the desktop filled up cannot slip past it.
    let refused = h.claim(&code, "Three").send().await.unwrap();
    assert_eq!(refused.status(), StatusCode::CONFLICT);
    assert!(refused.json::<Value>().await.unwrap()["detail"]
        .as_str()
        .unwrap()
        .contains("revoke one"));
    assert_eq!(h.count("bindings"), 2);

    // The desktop is told before it shows a code that cannot be claimed.
    let refused = client
        .post(h.url(&format!("/api/v1/devices/{}/pairings", h.device_id)))
        .bearer_auth(&h.device_token)
        .json(&json!({"scopes":[]}))
        .send()
        .await
        .unwrap();
    assert_eq!(refused.status(), StatusCode::CONFLICT);

    // An expired phone frees its place, and the code that was refused still works.
    h.state
        .inner
        .db
        .lock()
        .execute(
            "UPDATE bindings SET expires_at=?1 WHERE mobile_name='One'",
            [now_ms() as i64 - 1],
        )
        .unwrap();
    let claim = h.claim(&code, "Three").send().await.unwrap();
    assert_eq!(claim.status(), StatusCode::OK);
    assert_eq!(h.count("bindings"), 3);
}

#[cfg(unix)]
#[tokio::test]
async fn legacy_database_gains_binding_lifetimes_and_private_permissions() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let database_path = dir.path().join("data").join("sync.db");
    {
        std::fs::create_dir_all(database_path.parent().unwrap()).unwrap();
        let db = Connection::open(&database_path).unwrap();
        db.execute_batch(
            "CREATE TABLE devices(
               id TEXT PRIMARY KEY, installation_id TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
               token_hash TEXT NOT NULL, created_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, revoked_at INTEGER
             );
             CREATE TABLE pairings(
               id TEXT PRIMARY KEY, device_id TEXT NOT NULL REFERENCES devices(id),
               secret_hash TEXT NOT NULL, expires_at INTEGER NOT NULL, claimed_at INTEGER
             );
             CREATE TABLE bindings(
               id TEXT PRIMARY KEY, device_id TEXT NOT NULL REFERENCES devices(id),
               mobile_name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
               scopes_json TEXT NOT NULL, created_at INTEGER NOT NULL, revoked_at INTEGER
             );
             INSERT INTO devices VALUES('d','i','desktop','x',1,1,NULL);
             INSERT INTO bindings VALUES('bind_old','d','Old phone','old','[\"sessions.read\"]',1,NULL);
             INSERT INTO bindings VALUES('desktop-monitor-1','d','Kode Desktop Monitor','mon','[]',1,NULL);
             INSERT INTO bindings VALUES('bind_revoked','d','Gone','gone','[]',1,5);",
        )
        .unwrap();
    }
    // The file and directory an earlier server left open to every user.
    std::fs::set_permissions(&database_path, std::fs::Permissions::from_mode(0o644)).unwrap();
    std::fs::set_permissions(
        database_path.parent().unwrap(),
        std::fs::Permissions::from_mode(0o755),
    )
    .unwrap();
    let state = ServerState::open(ServerConfig {
        database_path: database_path.clone(),
        public_url: "https://sync.example.test".into(),
    })
    .unwrap();
    let db = state.inner.db.lock();
    let columns = |table: &str| -> Vec<String> {
        db.prepare(&format!("PRAGMA table_info({table})"))
            .unwrap()
            .query_map([], |row| row.get::<_, String>(1))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap()
    };
    assert!(columns("bindings").contains(&"expires_at".to_string()));
    assert!(columns("bindings").contains(&"last_used_at".to_string()));
    assert!(columns("pairings").contains(&"scopes_json".to_string()));
    assert!(columns("session_creates").contains(&"created_at".to_string()));
    // A phone paired before lifetimes existed gets a full window to rotate;
    // the desktop's monitor binding and revoked rows are left alone.
    let ttl = state.inner.policy.lock().binding_ttl_ms as i64;
    let expires: Option<i64> = db
        .query_row(
            "SELECT expires_at FROM bindings WHERE id='bind_old'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    let now = now_ms() as i64;
    assert!(expires.unwrap() > now + ttl - 5_000);
    for untouched in ["desktop-monitor-1", "bind_revoked"] {
        let expires: Option<i64> = db
            .query_row(
                "SELECT expires_at FROM bindings WHERE id=?1",
                [untouched],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(expires, None, "{untouched}");
    }
    db.execute(
        "INSERT INTO pairings(id,device_id,secret_hash,expires_at) VALUES('p','d','s',1)",
        [],
    )
    .unwrap();
    assert_eq!(
        db.query_row("SELECT scopes_json FROM pairings WHERE id='p'", [], |row| {
            row.get::<_, String>(0)
        })
        .unwrap(),
        "[]"
    );
    drop(db);
    let mode =
        |path: &std::path::Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode(&database_path), 0o600);
    assert_eq!(mode(database_path.parent().unwrap()), 0o700);
    // SQLite gives the write-ahead log the mode of the database file.
    assert_eq!(mode(&database_path.with_extension("db-wal")), 0o600);
}

#[tokio::test]
async fn sweep_drops_aged_rows_and_keeps_live_history() {
    let h = Harness::new().await;
    {
        let mut policy = h.state.inner.policy.lock();
        policy.retention.event_ttl_ms = 1_000;
        policy.retention.session_ttl_ms = 1_000;
        policy.retention.command_ttl_ms = 1_000;
        policy.retention.create_ttl_ms = 1_000;
        policy.retention.pairing_ttl_ms = 1_000;
        policy.retention.max_db_bytes = 0;
    }
    let old = now_ms() as i64 - 10_000;
    let now = now_ms() as i64;
    h.insert_binding("sweeper", "sweeper-token", &READ, None);
    {
        let db = h.state.inner.db.lock();
        for (id, status) in [(1, "idle"), (2, "exited")] {
            db.execute(
                "INSERT INTO sessions(id,device_id,boot_id,local_id,dto_json,updated_at) VALUES(?1,?2,'boot',?1,?3,?4)",
                params![
                    id,
                    h.device_id,
                    json!({"id":id,"status":status,"backend_key":"codex","title":"t","tokens":{}}).to_string(),
                    if id == 2 { old } else { now }
                ],
            )
            .unwrap();
        }
        let envelope = |ts: i64| {
            json!({"protocol_version":"v1","schema_version":1,"session_id":1,"ts":ts,"type":"message","payload":{"text":"m"}})
                .to_string()
        };
        for (key, session, ts) in [("fresh", 1, now), ("aged", 1, old), ("gone", 2, now)] {
            db.execute(
                "INSERT INTO events(device_id,cloud_session_id,event_key,ts,kind,envelope_json)
                 VALUES(?1,?2,?3,?4,'message',?5)",
                params![h.device_id, session, key, ts, envelope(ts)],
            )
            .unwrap();
        }
        for (id, session, updated) in [("c-old", 1, old), ("c-fresh", 1, now), ("c-gone", 2, now)] {
            db.execute(
                "INSERT INTO commands(id,binding_id,device_id,cloud_session_id,local_session_id,idempotency_key,kind,payload_json,status,created_at,expires_at,updated_at)
                 VALUES(?1,'sweeper',?2,?3,1,?1,'input','{}','executed',?4,?4,?4)",
                params![id, h.device_id, session, updated],
            )
            .unwrap();
        }
        db.execute(
            "INSERT INTO pairings(id,device_id,secret_hash,expires_at,claimed_at,scopes_json)
             VALUES('p-old',?1,'s',?2,1,'[]')",
            params![h.device_id, old],
        )
        .unwrap();
        for (id, created) in [("sc-old", old), ("sc-new", now)] {
            db.execute(
                "INSERT INTO session_creates(id,binding_id,device_id,idempotency_key,payload_json,status_code,created_at)
                 VALUES(?1,'sweeper',?2,?1,'{}',200,?3)",
                params![id, h.device_id, created],
            )
            .unwrap();
        }
    }
    assert_eq!(
        h.state.sweep().unwrap(),
        SweepReport {
            pairings: 1,
            commands: 2,
            session_creates: 1,
            events: 2,
            sessions: 1,
        }
    );
    for (table, left) in [
        ("sessions", 1),
        ("events", 1),
        ("commands", 1),
        ("pairings", 0),
        ("session_creates", 1),
        ("bindings", 1),
    ] {
        assert_eq!(h.count(table), left, "{table}");
    }
    let kept: String = h
        .state
        .inner
        .db
        .lock()
        .query_row("SELECT event_key FROM events", [], |row| row.get(0))
        .unwrap();
    assert_eq!(kept, "fresh");
    // Nothing left to remove: a second pass is quiet.
    assert_eq!(h.state.sweep().unwrap(), SweepReport::default());
}

#[tokio::test]
async fn sweep_trims_the_oldest_events_once_the_database_exceeds_its_budget() {
    let h = Harness::new().await;
    // Room for the schema, the session and about 500 of the events.
    let budget = h.live_bytes() + 3 * 1024 * 1024;
    let first_ts = now_ms() as i64;
    {
        let db = h.state.inner.db.lock();
        db.execute(
            "INSERT INTO sessions(id,device_id,boot_id,local_id,dto_json,updated_at)
             VALUES(1,?1,'boot',1,'{\"id\":1,\"status\":\"idle\"}',1)",
            [h.device_id.as_str()],
        )
        .unwrap();
        let text = "x".repeat(4096);
        for index in 0..2500i64 {
            let ts = first_ts + index;
            let envelope = json!({
                "protocol_version":"v1","schema_version":1,"session_id":1,"ts":ts,"type":"message",
                "payload":{"text":text}
            });
            db.execute(
                "INSERT INTO events(device_id,cloud_session_id,event_key,ts,kind,envelope_json)
                 VALUES(?1,1,?2,?3,'message',?4)",
                params![h.device_id, format!("e{index}"), ts, envelope.to_string()],
            )
            .unwrap();
        }
    }
    assert!(h.live_bytes() > budget);
    h.state.inner.policy.lock().retention.max_db_bytes = budget;
    let report = h.state.sweep().unwrap();
    // Whole batches of the oldest events go until the database fits again;
    // everything newer stays.
    assert_eq!(report.events % 1000, 0, "{report:?}");
    assert!(report.events > 0 && report.events < 2500, "{report:?}");
    assert!(h.live_bytes() <= budget, "{} > {budget}", h.live_bytes());
    let (count, oldest): (i64, i64) = h
        .state
        .inner
        .db
        .lock()
        .query_row("SELECT COUNT(*), MIN(ts) FROM events", [], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })
        .unwrap();
    assert_eq!(count, 2500 - report.events as i64);
    assert_eq!(oldest, first_ts + report.events as i64);
    // A database within its budget is left alone.
    assert_eq!(h.state.sweep().unwrap(), SweepReport::default());
}

/// Where a client exercises a declared capability.
fn capability_route(capability: &str) -> (reqwest::Method, &'static str) {
    match capability {
        kode_relay_protocol::FEATURE_PA_MOBILE_PROXY => (reqwest::Method::GET, "/api/v1/pa/state"),
        kode_relay_protocol::FEATURE_PA_GIT => (reqwest::Method::GET,"/api/v1/pa/git"),
        kode_relay_protocol::FEATURE_PA_CONFIG => (reqwest::Method::GET,"/api/v1/pa/config"),
        kode_relay_protocol::FEATURE_PA_REFLECTIONS => (reqwest::Method::GET,"/api/v1/pa/reflections"),
        "pairing.scopes" => (reqwest::Method::POST, "/api/v1/devices/none/pairings"),
        "bindings.rotate" => (reqwest::Method::POST, "/api/v1/auth/token"),
        "bindings.device-revoke" => (reqwest::Method::GET, "/api/v1/devices/none/bindings"),
        kode_relay_protocol::session_capability::QUEUE_EDIT => {
            (reqwest::Method::PATCH, "/api/v1/sessions/1/queue/x")
        }
        kode_relay_protocol::session_capability::QUEUE_STEER => {
            (reqwest::Method::POST, "/api/v1/sessions/1/queue/x/steer")
        }
        kode_relay_protocol::session_capability::WORKBENCH_BOTS => (
            reqwest::Method::GET,
            "/api/v1/messaging/workbench/bot-tasks",
        ),
        kode_relay_protocol::session_capability::SESSION_CURSOR => {
            (reqwest::Method::GET, "/api/v1/messaging/sessions/1/cursor")
        }
        kode_relay_protocol::session_capability::SESSION_DISPATCH_CREATE => {
            (reqwest::Method::PUT, "/api/v1/sessions")
        }
        kode_relay_protocol::session_capability::INPUT_MODE => {
            (reqwest::Method::POST, "/api/v1/sessions/1/input")
        }
        other => panic!("capability {other} has no route in this test"),
    }
}

#[tokio::test]
async fn healthz_declares_capabilities_whose_routes_exist() {
    let h = Harness::new().await;
    let client = Harness::client();
    let health: Value = client
        .get(h.url("/api/v1/healthz"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(health["status"], "ok");
    assert_eq!(health["capabilities"], json!(CAPABILITIES));
    // Every declared feature has a route behind it. A missing route answers
    // 404 or 405; a present one refuses a request that carries no token.
    for capability in CAPABILITIES {
        let (method, path) = capability_route(capability);
        let response = client
            .request(method, h.url(path))
            .json(&json!({}))
            .send()
            .await
            .unwrap();
        let status = response.status();
        assert!(
            !matches!(
                status,
                StatusCode::NOT_FOUND | StatusCode::METHOD_NOT_ALLOWED
            ),
            "{capability}: {status}"
        );
        assert_ne!(
            status,
            StatusCode::OK,
            "{capability} answered without a token"
        );
    }
    // The plain alias and the namespaced one agree.
    let alias: Value = client
        .get(h.url("/healthz"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(alias["capabilities"], json!(CAPABILITIES));
}

fn assert_session_tree(value: &Value, stable_id: i64) {
    match value {
        Value::Array(rows) => rows.iter().for_each(|row| assert_session_tree(row, stable_id)),
        Value::Object(fields) => for (key, child) in fields {
            if key.contains("session_id") || (key == "id" && value["kind"] == "blocking") {
                if let Some(id) = child.as_i64().or_else(|| child.as_str()?.parse().ok()) {
                    assert!(id < 1 << 40, "desktop ID leaked in {key}: {id}");
                    if id == stable_id {
                        let uuid = if key == "id" { "session_uuid".into() } else { key.replace("session_id", "session_uuid") };
                        assert_eq!(value[uuid], "stable", "{value}");
                    }
                }
            }
            assert_session_tree(child, stable_id);
        },
        _ => {}
    }
}

#[tokio::test]
async fn paired_pa_routes_preserve_method_query_body_and_response() {
    use reqwest::Method;
    let h = Harness::new().await;
    let claim = h.pair(json!(["sessions.send"]), "PA phone").await;
    let mut agent = h.agent().await;
    agent.send(Message::Text(json!({
        "type":"hello", "boot_id":"boot", "sessions":[],
        "capabilities":[kode_relay_protocol::FEATURE_PA_MOBILE_PROXY],
    }).to_string())).await.unwrap();
    let (cloud_session_id, stable_id) = {
        let mut db = h.state.inner.db.lock();
        let tx = db.transaction().unwrap();
        let (id, _, _) = upsert_session_tx(&tx, &h.device_id, "boot", 480, json!({"id":480})).unwrap();
        let (stable, _, _) = upsert_session_tx(&tx, &h.device_id, "boot", 1 << 40,
            json!({"id":1i64 << 40,"session_uuid":"stable"})).unwrap();
        tx.commit().unwrap();
        (id, stable)
    };
    // Wait for the server to record the capability before making HTTP requests.
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if h.state.inner.agents.lock()[&h.device_id].capabilities
                .iter().any(|cap| cap == kode_relay_protocol::FEATURE_PA_MOBILE_PROXY)
            {
                break;
            }
            tokio::task::yield_now().await;
        }
    }).await.unwrap();

    for (method, path, body, legacy, status) in [
        (Method::GET, "/api/v1/pa/state", None, false, 200),
        (Method::PUT, "/api/v1/pa/runtime", Some(json!({"backend_key":"codex"})), false, 409),
        (Method::GET, "/api/v1/pa/proposals?status=all", None, false, 200),
        (Method::POST, "/api/v1/pa/proposals/example/review", Some(json!({"action":"discuss_with_pa"})), false, 200),
        (Method::POST, "/api/v1/pa/proposals/missing/review", Some(json!({"action":"discuss_with_pa"})), false, 200),
        (Method::GET, "/api/v1/pa/messages/example", None, false, 200),
        (Method::GET, "/api/v1/pa/messages/missing", None, false, 200),
        (Method::POST, "/api/v1/pa/messages", Some(json!({"text":"hi","client_msg_id":"one"})), false, 202),
        (Method::DELETE, "/api/v1/pa/profile/episodes/one", None, false, 200),
        (Method::GET, "/api/v1/activity?status=pending&limit=50", None, false, 200),
        (Method::GET, "/api/v1/pa/config", None, true, 200),
        (Method::PUT, "/api/v1/pa/git", Some(json!({"branch":"main"})), true, 200),
        (Method::GET, "/api/v1/pa/reflections", None, true, 200),
    ] {
        let request = Harness::client().request(method.clone(), h.url(path)).bearer_auth(token(&claim));
        let request = if let Some(body) = &body { request.json(body) } else { request };
        let response = tokio::spawn(request.send());
        let frame = next_setup(&mut agent).await;
        if legacy {
            assert_eq!(frame["kind"], "pa.documents");
            assert_eq!(frame["payload"]["path"], path.trim_start_matches("/api/v1/pa/"));
            assert_eq!(frame["payload"]["body"], body.unwrap_or(json!({})));
        } else {
            assert_eq!(frame["kind"], kode_relay_protocol::SETUP_KIND_PA_MOBILE);
            assert_eq!(frame["payload"]["uri"], path);
            assert_eq!(frame["payload"]["body"], body.unwrap_or(Value::Null));
        }
        assert_eq!(frame["payload"]["method"], method.as_str());
        let fixture = |id: Value, missing: Value, from_bridge: bool| match path {
            "/api/v1/pa/state" => {
                let devices = json!([
                    {"device_id":"installation", "active_contacts":[
                        {"device_id":"messaging-node","target_session_id":id},
                        {"device_id":"self","target_session_id":missing},
                        {"device_id":"remote","target_session_id":"480"}
                    ], "partner_tasks":[
                        {"device_id":"installation","session_id":id},
                        {"device_id":"installation","session_id":missing},
                        {"device_id":"remote","session_id":"480"}
                    ]},
                    {"device_id":"remote","active_contacts":[{"device_id":"remote","target_session_id":"480"}],
                        "partner_tasks":[{"device_id":"remote","session_id":"480"}]}
                ]);
                let mut state = json!({"pa_state":{"primary_device_id":"installation","active_session_cursor":id},
                    "devices":devices,"snapshot":{"devices":devices}});
                if from_bridge {
                    state["_sync_local_messaging_node"] = json!("messaging-node");
                }
                state
            }
            "/api/v1/pa/proposals/example/review" => json!({"session_id":id}),
            "/api/v1/pa/proposals/missing/review" => json!({"session_id":missing}),
            "/api/v1/pa/messages/example" => json!({"session":{"id":id.as_str().unwrap().parse::<i64>().unwrap()}}),
            "/api/v1/pa/messages/missing" => json!({"session":{"id":if from_bridge { json!(481) } else { Value::Null }}}),
            "/api/v1/activity?status=pending&limit=50" => json!({"items":[
                {"kind":"blocking","id":id,"entity_key":"blocking:480"},
                {"kind":"blocking","id":missing},
                {"kind":"task","id":"480","data":{"session_id":id.as_str().unwrap().parse::<i64>().unwrap()}},
                {"kind":"plan","data":{"session_id":if from_bridge { json!(481) } else { Value::Null }}},
                {"kind":"workspace","data":{"session_id":480,"payload":{"session_node_id":"remote"}}},
                {"kind":"outbound","data":{"session_id":480,"session_node_id":"remote","payload":{"session_node_id":"local"}}},
                {"kind":"notice","data":{"session_id":if from_bridge {480} else {cloud_session_id}}}
            ]}),
            _ => json!({"fixture":path,"version":7}),
        };
        let enrich = |mut value: Value, desktop: bool| {
            let id = if desktop { 1i64 << 40 } else { stable_id };
            let mut row = json!({"device_id":"messaging-node","session_id":id,"target_session_id":id.to_string()});
            if !desktop {
                row["session_uuid"] = json!("stable");
                row["target_session_uuid"] = json!("stable");
            }
            if path == "/api/v1/pa/state" {
                use kode_relay_protocol::{DeviceStateSummary, PaCollabEntry, PaPartnerContact, PaPartnerTask};
                let uuid = (!desktop).then(|| "stable".to_owned());
                let summary = DeviceStateSummary {
                    device_id: "installation".into(),
                    online: true,
                    active_contacts: vec![PaPartnerContact {
                        dispatch_id: "dispatch".into(),
                        bot_id: "partner".into(),
                        bot_name: "Partner".into(),
                        device_id: "messaging-node".into(),
                        mode: "task".into(),
                        summary: "Review".into(),
                        status: "in_progress".into(),
                        target_session_id: Some(id.to_string()),
                        target_session_uuid: uuid.clone(),
                        messaging_session_id: None,
                        updated_at_ms: 1,
                    }],
                    partner_tasks: vec![PaPartnerTask {
                        device_id: Some("installation".into()),
                        session_id: Some(id.to_string()),
                        session_uuid: uuid.clone(),
                        ..Default::default()
                    }],
                    collab: vec![PaCollabEntry {
                        id: "dispatch".into(),
                        action: "pa_partner_dispatch".into(),
                        session_id: Some(id.to_string()),
                        session_uuid: uuid,
                        ..Default::default()
                    }],
                    recent_collabs: vec![row],
                    ..Default::default()
                };
                let summary = json!(summary);
                for prefix in ["", "/devices/0", "/snapshot/devices/0"] {
                    let obj = value.pointer_mut(prefix).unwrap();
                    obj["recent_collabs"] = summary["recent_collabs"].clone();
                    obj["collab"] = summary["collab"].clone();
                    if !prefix.is_empty() {
                        for key in ["active_contacts", "partner_tasks"] {
                            obj[key].as_array_mut().unwrap().push(summary[key][0].clone());
                        }
                    }
                }
            } else if path.starts_with("/api/v1/activity") {
                if desktop { value["_sync_local_messaging_node"] = json!("messaging-node"); }
                let items = value["items"].as_array_mut().unwrap();
                for kind in ["task","plan","workspace","outbound","collab","notice","watch",
                    "request","proposal","receipt","policy","promotion","reminder"] {
                    items.push(json!({"kind":kind,"data":{"session_node_id":"messaging-node","payload":row,
                        "session_id":if desktop {480} else {stable_id},"session_uuid":"stable"}}));
                }
                items.push(json!({"kind":"blocking","id":id,"session_uuid":"stable"}));
                items.push(json!({"kind":"collab","data":{"session_uuid":"missing",
                    "session_id":if desktop {json!(480)} else {Value::Null}}}));
                items.push(json!({"kind":"collab","data":{"device_id":"remote",
                    "session_id":480,"session_uuid":"stable"}}));
            }
            value
        };
        let reply = enrich(fixture(json!("480"), json!("481"), true), true);
        agent.send(Message::Text(json!({
            "type":"setup.result", "request_id":frame["request_id"],
            "boot_id":"boot", "status":status, "body":reply,
        }).to_string())).await.unwrap();
        let response = response.await.unwrap().unwrap();
        assert_eq!(response.status().as_u16(), status);
        let expected = fixture(json!(cloud_session_id.to_string()), Value::Null, false);
        let actual = response.json::<Value>().await.unwrap();
        assert_session_tree(&actual, stable_id);
        assert_eq!(actual, enrich(expected, false));
    }
}

#[tokio::test]
async fn paired_pa_routes_refuse_unbound_offline_and_legacy_desktops() {
    let h = Harness::new().await;
    let claim = h.pair(json!(["sessions.send"]), "PA phone").await;
    let reader = h.pair(json!(["sessions.content.read"]), "Reader").await;
    h.insert_binding("desktop-monitor-test", "monitor-token", &["sessions.send", "workers.monitor"], Some(now_ms() as i64 + 60_000));
    let client = Harness::client();
    let other: Value = client.post(h.url("/api/v1/devices/register"))
        .json(&json!({"installation_id":"another","name":"Other Mac"}))
        .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    let other_id = other["device_id"].as_str().unwrap();
    for path in ["/api/v1/pa/state", "/api/v1/pa/document-sync"] {
        let url = h.url(path);
        assert_eq!(client.get(&url).send().await.unwrap().status(), 401);
        assert_eq!(client.get(&url).bearer_auth(token(&reader)).send().await.unwrap().status(), 403);
        for bearer in [token(&claim), "monitor-token"] {
            let response = client.get(&url).bearer_auth(bearer)
                .header(kode_relay_protocol::NODE_HEADER, other_id)
                .send().await.unwrap();
            assert_eq!(response.status(), 403);
        }
        let expected = if path.ends_with("/state") { 409 } else { 501 };
        assert_eq!(client.get(&url).bearer_auth(token(&claim)).send().await.unwrap().status(), expected);
    }
    let _legacy = h.agent().await;
    for path in ["/api/v1/pa/state", "/api/v1/pa/document-sync"] {
        let response = client.get(h.url(path)).bearer_auth(token(&claim)).send().await.unwrap();
        assert_eq!(response.status(), 501);
        assert_eq!(response.json::<Value>().await.unwrap()["error"], "pa_unsupported");
    }
    for (method, path, detail) in [
        (reqwest::Method::POST, "/api/v1/pa/document-sync", "Document sync"),
        (reqwest::Method::POST, "/api/v1/pa/incognito", "Incognito"),
        (reqwest::Method::DELETE, "/api/v1/pa/incognito/1", "Incognito"),
        (reqwest::Method::POST, "/api/v1/pa/incognito/1/messages", "Incognito"),
        (reqwest::Method::POST, "/api/v1/pa/incognito/1/attachments", "Incognito"),
        (reqwest::Method::POST, "/api/v1/pa/incognito/1/attachments/preview", "Incognito"),
    ] {
        let response = client.request(method, h.url(path)).bearer_auth(token(&claim))
            .json(&json!({})).send().await.unwrap();
        assert_eq!(response.status(), 501);
        assert!(response.json::<Value>().await.unwrap()["detail"].as_str().unwrap().starts_with(detail));
    }
    assert_eq!(client.put(h.url("/api/v1/pa/document-sync")).bearer_auth(token(&claim))
        .json(&json!({})).send().await.unwrap().status(), 405);
}
