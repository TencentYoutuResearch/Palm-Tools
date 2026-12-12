use axum::{
    extract::{Query, Request as AxumRequest},
    http::{HeaderMap, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use kode_bridge::messaging::{Config as HubConfig, Hub, Peer, SshConfig};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    net::Ipv4Addr,
    sync::{Arc, Mutex as StdMutex},
};

async fn serve(app: Router) -> String {
    let l = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        .await
        .unwrap();
    let url = format!("http://{}", l.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
    url
}
static ENV: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
struct Fixture {
    _dir: tempfile::TempDir,
    old: Vec<(&'static str, Option<std::ffi::OsString>)>,
    _guard: tokio::sync::MutexGuard<'static, ()>,
    url: String,
    client: reqwest::Client,
}
impl Drop for Fixture {
    fn drop(&mut self) {
        for (key, v) in self.old.drain(..) {
            if let Some(v) = v {
                std::env::set_var(key, v)
            } else {
                std::env::remove_var(key)
            }
        }
    }
}
impl Fixture {
    async fn new(direct: &str, cloud: Value) -> Self {
        let guard = ENV.lock().await;
        let dir = tempfile::tempdir().unwrap();
        let mut old = vec![];
        let hosts_path = dir.path().join("unified-hosts.json");
        old.push(("KODE_UNIFIED_HOSTS_PATH", std::env::var_os("KODE_UNIFIED_HOSTS_PATH")));
        std::env::set_var("KODE_UNIFIED_HOSTS_PATH", &hosts_path);
        for (key, value) in [
            (
                "KODE_GUI_STATE_PATH",
                json!({"endpoints":[{"id":"dev-box","display_name":"Development","base_url":direct,"token":"endpoint-secret"}]}),
            ),
            ("KODE_CLOUD_SYNC_CONFIG", cloud),
        ] {
            let p = dir.path().join(key);
            std::fs::write(&p, value.to_string()).unwrap();
            old.push((key, std::env::var_os(key)));
            std::env::set_var(key, p);
        }
        let ctx = kode_bridge::build_test_ctx(Default::default(), "admin".into());
        let url = serve(kode_bridge::build_router(ctx.clone())).await;
        *ctx.listen_addr.lock() = Some(url.trim_start_matches("http://").parse().unwrap());
        Self {
            url,
            client: reqwest::Client::builder().no_proxy().build().unwrap(),
            _dir: dir,
            old,
            _guard: guard,
        }
    }
    async fn call(&self, method: &str, path: &str, body: Option<Value>) -> Value {
        let mut r = self
            .client
            .request(
                method.parse().unwrap(),
                format!("{}/api/v1/nodes{path}", self.url),
            )
            .bearer_auth("admin");
        if let Some(b) = body {
            r = r.json(&b)
        }
        r.send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap()
    }
}
#[tokio::test]
async fn listing_redacts_tokens() {
    let f = Fixture::new("https://bridge.example", json!({})).await;
    let v = f.call("GET", "", None).await;
    assert!(!v.to_string().contains("endpoint-secret"));
    let nodes = v["nodes"].as_array().unwrap();
    assert_eq!(nodes.len(), 2);
    assert_eq!(nodes[0]["is_local"], true);
    for id in ["self", "local", nodes[0]["node_id"].as_str().unwrap()] {
        assert!(f.call("GET", &format!("/{id}/sessions"), None).await["sessions"].is_array());
    }
    assert_eq!(nodes[1]["preferred_transport"], "direct");
    assert_eq!(
        f.client
            .get(format!("{}/api/v1/nodes", f.url))
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
}
#[tokio::test]
async fn session_tools_discover_nodes_and_dispatch_codex() {
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };
    let creates = Arc::new(AtomicUsize::new(0));
    let hits = creates.clone();
    let remote = serve(
        Router::new()
            .route(
                "/api/v1/backends",
                get(|| async { Json(json!({"backends":["codex"]})) }),
            )
            .route(
                "/api/v1/fs/list",
                get(|Query(q): Query<HashMap<String, String>>| async move { Json(q) }),
            )
            .route(
                "/api/v1/sessions/42/input",
                post(|Json(b): Json<Value>| async move { Json(b) }),
            )
            .route(
                "/api/v1/sessions/42/transcript",
                get(|Query(q): Query<HashMap<String, String>>| async move {
                    assert_eq!(q["limit"], "1");
                    Json(json!({"messages":[{"text":"continue"}]}))
                }),
            )
            .route(
                "/api/v1/sessions/42/interrupt",
                post(|Json(b): Json<Value>| async move {
                    assert_eq!(b, json!({}));
                    Json(json!({"ok":true}))
                }),
            )
            .route(
                "/api/v1/sessions",
                get(|| async { Json(json!({"sessions":[{"id":42}]})) }).post(
                    move |headers: HeaderMap, Json(body): Json<Value>| async move {
                        hits.fetch_add(1, Ordering::SeqCst);
                        assert_eq!(headers["authorization"], "Bearer endpoint-secret");
                        assert_eq!(body["backend_key"], "codex");
                        assert_eq!(body["prompt"], "Review the patch");
                        assert_eq!(body["idempotency_key"], "remote-review");
                        Json(json!({"id":42,"backend_key":"codex"}))
                    },
                ),
            ),
    )
    .await;
    let f = Fixture::new(&remote, json!({})).await;
    let ctx = kode_bridge::build_test_ctx(Default::default(), "admin".into());
    let hub = kode_bridge::messaging::Hub::open(
        kode_bridge::messaging::Config {
            node_id: "local-test".into(),
            database: f._dir.path().join("hub.sqlite"),
            peers: vec![],
        },
        &ctx,
    )
    .unwrap();
    let url = format!(
        "{}/api/v1/messaging/session-tools/call",
        serve(hub.router()).await
    );
    let call = |name: &str, args: Value| {
        f.client
            .post(&url)
            .bearer_auth("admin")
            .json(&json!({"caller_session":"test-caller","name":name,"arguments":args}))
            .send()
    };
    let nodes: Value = call("kode_nodes_list", json!({}))
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(!nodes.to_string().contains("endpoint-secret"));
    assert_eq!(nodes["nodes"][0]["is_local"], true);
    assert_eq!(nodes["nodes"][1]["node_id"], "dev-box");
    let target = &nodes["nodes"][1]["node_id"];
    let backends = f.call("GET", "/dev-box/backends", None).await;
    assert_eq!(backends["backends"][0], "codex");
    assert_eq!(
        f.call("GET", "/dev-box/fs/list?path=%2Fa%20b", None).await["path"],
        "/a b"
    );
    assert_eq!(
        call("kode_node_backends", json!({"node_id":target}))
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap(),
        backends
    );
    let mut args = json!({"node_id":target,"agent":backends["backends"][0],"title":"Review","task":"Review the patch","idempotency_key":"remote-review"});
    let created: Value = call("kode_sessions_create", args.clone())
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        created,
        json!({"ok":true,"remote":true,"node_id":"dev-box","transport":"direct","session":{"id":42,"backend_key":"codex"}})
    );
    assert_eq!(
        call("kode_sessions_create", args.clone())
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap(),
        created
    );
    args["title"] = json!("Another review");
    assert_eq!(
        call("kode_sessions_create", args).await.unwrap().status(),
        409
    );
    assert_eq!(creates.load(Ordering::SeqCst), 1);
    let sessions = call("kode_node_sessions_list", json!({"node_id":target}))
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(sessions["sessions"][0]["id"], created["session"]["id"]);
    let sid = sessions["sessions"][0]["id"].to_string();
    for (name, extra, expected) in [
        (
            "kode_node_session_send",
            json!({"text":"continue"}),
            json!({"text":"continue"}),
        ),
        (
            "kode_node_session_read",
            json!({"limit":1}),
            json!({"messages":[{"text":"continue"}]}),
        ),
        ("kode_node_session_interrupt", json!({}), json!({"ok":true})),
    ] {
        let mut args = extra;
        args["node_id"] = target.clone();
        args["session_id"] = json!(sid);
        assert_eq!(
            call(name, args)
                .await
                .unwrap()
                .error_for_status()
                .unwrap()
                .json::<Value>()
                .await
                .unwrap(),
            expected
        );
    }
}
#[tokio::test]
async fn direct_session_lifecycle() {
    let app = Router::new()
        .route(
            "/api/v1/sessions",
            get(|| async { Json(json!({"sessions":[{"id":7}]})) }).post(
                |h: HeaderMap, Json(b): Json<Value>| async move {
                    assert_eq!(h["authorization"], "Bearer endpoint-secret");
                    Json(b)
                },
            ),
        )
        .route(
            "/api/v1/sessions/7/input",
            post(|Json(b): Json<Value>| async move { Json(b) }),
        )
        .route(
            "/api/v1/sessions/7/history",
            get(|Query(q): Query<HashMap<String, String>>| async move { Json(q) }),
        )
        .route(
            "/api/v1/sessions/7",
            axum::routing::delete(|| async { Json(json!({"deleted":true})) }),
        );
    let f = Fixture::new(&serve(app).await, json!({})).await;
    for backend in ["claude", "codex"] {
        let base = "/dev-box/sessions";
        assert_eq!(
            f.call("POST", base, Some(json!({"backend_key":backend})))
                .await["backend_key"],
            backend
        );
        assert_eq!(f.call("GET", base, None).await["sessions"][0]["id"], 7);
        assert_eq!(
            f.call(
                "POST",
                "/Development/sessions/7/input",
                Some(json!({"text":"hi"}))
            )
            .await["text"],
            "hi"
        );
        assert_eq!(
            f.call("GET", "/dev-box/sessions/7/history?from=2&limit=5", None)
                .await,
            json!({"from":"2","limit":"5"})
        );
        assert_eq!(
            f.call("DELETE", "/dev-box/sessions/7", None).await["deleted"],
            true
        );
    }
}
#[tokio::test]
async fn connection_refused_falls_back_to_worker() {
    let app = Router::new()
        .route(
            "/api/v1/workers",
            get(|| async { Json(json!({"workers":[{"worker_id":"dev-box","online":true}]})) }),
        )
        .route(
            "/api/v1/workers/dev-box/sessions",
            get(|h: HeaderMap| async move {
                assert_eq!(h["x-kode-worker-id"], "dev-box");
                assert_eq!(h["authorization"], "Bearer monitor");
                Json(json!({"sessions":[{"id":17}]}))
            }),
        );
    let app = app.route(
        "/api/v1/sessions/17/history",
        get(|| async {
            Json(json!({"events":[{"type":"message","payload":{"role":"user","text":"hi"}}]}))
        }),
    );
    let url = serve(app).await;
    let f=Fixture::new("http://127.0.0.1:1",json!({"installation_id":"local-test","active_backend_id":"sync","backends":[{"id":"sync","name":"Sync","server_url":url,"device_id":"self","device_token":"device","monitor_token":"monitor"}]})).await;
    assert_eq!(
        f.call("GET", "/dev-box/sessions", None).await["sessions"][0]["id"],
        17
    );
    assert_eq!(
        f.call("GET", "/dev-box/sessions/17/transcript", None).await["messages"][0]["text"],
        "hi"
    );
    assert_eq!(
        f.call("GET", "/dev-box/sessions/17/transcript?limit=0", None)
            .await["messages"],
        json!([])
    );
    for path in ["backends", "fs/list"] {
        let response = f
            .client
            .get(format!("{}/api/v1/nodes/dev-box/{path}", f.url))
            .bearer_auth("admin")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 501);
        assert_eq!(
            response.text().await.unwrap(),
            "node endpoint requires local, direct, or SSH transport"
        );
    }
}

// Hub peer credentials: a link token only opens the node-directory REST surface.
const LINK_TOKEN: &str = "peer-link-secret-0123456789abcdef0123456789";
const LOCAL_NODE: &str = "local-hub";
const REMOTE_NODE: &str = "remote-hub";

type SeenHeaders = Arc<StdMutex<Vec<(String, String)>>>;

fn env_file(dir: &std::path::Path, name: &str, value: &Value) -> String {
    let path = dir.join(name);
    std::fs::write(&path, value.to_string()).unwrap();
    path.to_string_lossy().into_owned()
}
fn set_env(
    old: &mut Vec<(&'static str, Option<std::ffi::OsString>)>,
    key: &'static str,
    value: String,
) {
    old.push((key, std::env::var_os(key)));
    std::env::set_var(key, value);
}
fn unset_env(old: &mut Vec<(&'static str, Option<std::ffi::OsString>)>, key: &'static str) {
    old.push((key, std::env::var_os(key)));
    std::env::remove_var(key);
}
fn restore_env(old: &mut Vec<(&'static str, Option<std::ffi::OsString>)>) {
    for (key, value) in old.drain(..) {
        if let Some(value) = value {
            std::env::set_var(key, value)
        } else {
            std::env::remove_var(key)
        }
    }
}
struct EnvScope {
    _dir: tempfile::TempDir,
    old: Vec<(&'static str, Option<std::ffi::OsString>)>,
    _guard: tokio::sync::MutexGuard<'static, ()>,
}
impl EnvScope {
    async fn new() -> Self {
        let _guard = ENV.lock().await;
        let _dir = tempfile::tempdir().unwrap();
        let mut old = vec![];
        // No ambient messaging config may replace the hubs these tests open.
        unset_env(&mut old, "KODE_MESSAGING_CONFIG");
        set_env(&mut old, "KODE_AGENT_HUB_HOME", _dir.path().to_string_lossy().into_owned());
        Self { _dir, old, _guard }
    }
    fn gui_state(&mut self, endpoints: Value) {
        let path = env_file(self._dir.path(), "gui-state.json", &json!({"endpoints": endpoints}));
        set_env(&mut self.old, "KODE_GUI_STATE_PATH", path);
        let path = env_file(self._dir.path(), "cloud.json", &json!({}));
        set_env(&mut self.old, "KODE_CLOUD_SYNC_CONFIG", path);
        set_env(&mut self.old, "KODE_UNIFIED_HOSTS_PATH", self._dir.path().join("unified-hosts.json").to_string_lossy().into_owned());
    }
}
impl Drop for EnvScope {
    fn drop(&mut self) {
        restore_env(&mut self.old)
    }
}
fn open_hub(
    ctx: &Arc<kode_bridge::Ctx>,
    dir: &std::path::Path,
    node_id: &str,
    peers: Vec<Peer>,
) -> Arc<Hub> {
    Hub::open(
        HubConfig {
            node_id: node_id.into(),
            database: dir.join(format!("{node_id}-hub.sqlite")),
            peers,
        },
        ctx,
    )
    .unwrap()
}
fn peer(node_id: &str, url: Option<String>, ssh: Option<SshConfig>) -> Peer {
    Peer {
        node_id: node_id.into(),
        link_token: LINK_TOKEN.into(),
        url,
        ssh,
    }
}
async fn record_headers(
    axum::extract::State(seen): axum::extract::State<SeenHeaders>,
    headers: HeaderMap,
    req: AxumRequest,
    next: Next,
) -> Response {
    seen.lock().unwrap().push((
        headers
            .get("x-kode-node")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .into(),
        headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .into(),
    ));
    next.run(req).await
}
fn mock_remote(seen: SeenHeaders) -> Router {
    Router::new()
        .route(
            "/api/v1/sessions",
            post(|Json(body): Json<Value>| async move {
                Json(json!({"id":42,"backend_key":body["backend_key"]}))
            }),
        )
        .layer(middleware::from_fn_with_state(seen, record_headers))
}
/// A not-yet-upgraded remote: peer credentials get `status`, the old GUI
/// endpoint token still works.
fn rejecting_remote(seen: SeenHeaders, status: StatusCode) -> Router {
    Router::new()
        .route(
            "/api/v1/sessions",
            post(move |headers: HeaderMap, Json(body): Json<Value>| async move {
                if headers["authorization"] == format!("Bearer {LINK_TOKEN}") {
                    return (status, "peer credentials rejected").into_response();
                }
                assert_eq!(headers["authorization"], "Bearer endpoint-secret");
                Json(json!({"id":42,"backend_key":body["backend_key"]})).into_response()
            }),
        )
        .layer(middleware::from_fn_with_state(seen, record_headers))
}
struct PeerFixture {
    _env: EnvScope,
    url: String,
    client: reqwest::Client,
    seen: SeenHeaders,
}
impl PeerFixture {
    /// Local bridge with a real hub (peers derive from the mock remote's URL),
    /// plus the GUI endpoint snapshot the old directory used to rely on.
    async fn new(endpoints: Value, peers_of: impl FnOnce(&str) -> Vec<Peer>) -> Self {
        Self::with_remote(|_| endpoints, peers_of, mock_remote).await
    }
    async fn with_remote(
        endpoints_of: impl FnOnce(&str) -> Value,
        peers_of: impl FnOnce(&str) -> Vec<Peer>,
        remote_of: impl FnOnce(SeenHeaders) -> Router,
    ) -> Self {
        let mut env = EnvScope::new().await;
        let seen = SeenHeaders::default();
        let remote = serve(remote_of(seen.clone())).await;
        env.gui_state(endpoints_of(&remote));
        let ctx = kode_bridge::build_test_ctx(Default::default(), "admin".into());
        let hub = open_hub(&ctx, env._dir.path(), LOCAL_NODE, peers_of(&remote));
        let url = serve(kode_bridge::build_router(ctx.clone()).merge(hub.router())).await;
        *ctx.listen_addr.lock() = Some(url.trim_start_matches("http://").parse().unwrap());
        Self {
            _env: env,
            url,
            client: reqwest::Client::builder().no_proxy().build().unwrap(),
            seen,
        }
    }
    async fn call(&self, method: &str, path: &str, body: Option<Value>) -> reqwest::Response {
        let mut req = self
            .client
            .request(method.parse().unwrap(), format!("{}{path}", self.url))
            .bearer_auth("admin");
        if let Some(body) = body {
            req = req.json(&body)
        }
        req.send().await.unwrap()
    }
    async fn nodes(&self) -> Value {
        self.call("GET", "/api/v1/nodes", None)
            .await
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap()
    }
}

/// A link token plus `x-kode-node` only opens the path whitelist on a real
/// bridge `auth_layer`; everything else (including messaging and host control)
/// stays admin/session-token only.
#[tokio::test]
async fn peer_link_token_only_opens_whitelisted_rest_paths() {
    let env = EnvScope::new().await;
    let ctx = kode_bridge::build_test_ctx(Default::default(), "remote-admin".into());
    let hub = open_hub(&ctx, env._dir.path(), REMOTE_NODE, vec![peer(LOCAL_NODE, None, None)]);
    let url = serve(kode_bridge::build_router(ctx.clone()).merge(hub.router())).await;
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let call = |method: &str, path: &str, token: &str, node: Option<&str>| {
        let mut req = client
            .request(method.parse().unwrap(), format!("{url}{path}"))
            .bearer_auth(token);
        if let Some(node) = node {
            req = req.header("x-kode-node", node);
        }
        req.send()
    };
    for (method, path) in [
        ("GET", "/api/v1/sessions"),
        ("GET", "/api/v1/sessions/history"),
        ("GET", "/api/v1/backends"),
        ("GET", "/api/v1/backends/codex/models"),
        ("GET", "/api/v1/fs/list"),
    ] {
        let status = call(method, path, LINK_TOKEN, Some(LOCAL_NODE))
            .await
            .unwrap()
            .status();
        assert_ne!(status, StatusCode::UNAUTHORIZED, "whitelisted path {path}");
    }
    // These whitelisted paths have no handler on this router; their path
    // classification is covered by `peer_link_token_rest_whitelist_is_path_scoped`.
    for path in ["/api/v1/worker/inventory", "/api/v1/workspaces"] {
        assert_eq!(
            call("GET", path, LINK_TOKEN, Some(LOCAL_NODE))
                .await
                .unwrap()
                .status(),
            StatusCode::NOT_FOUND
        );
    }
    for (method, path) in [
        ("GET", "/api/v1/nodes"),
        ("GET", "/api/v1/host/status"),
        ("POST", "/api/v1/host/reload"),
        ("GET", "/api/v1/messaging/workbench/peers"),
        ("GET", "/api/v1/messaging/workbench/documents/ssh-hosts"),
        ("GET", "/api/v1/messaging/workbench/catalog"),
        ("GET", "/api/v1/hosts"),
        ("POST", "/api/v1/hosts/deploy"),
        ("POST", "/api/v1/hosts/dev-box/exec"),
    ] {
        let status = call(method, path, LINK_TOKEN, Some(LOCAL_NODE))
            .await
            .unwrap()
            .status();
        assert_eq!(status, StatusCode::UNAUTHORIZED, "blocked path {path}");
    }
    for (token, node) in [
        (LINK_TOKEN, None),
        (LINK_TOKEN, Some("unknown-node")),
        ("not-a-link-token", Some(LOCAL_NODE)),
    ] {
        assert_eq!(
            call("GET", "/api/v1/backends", token, node)
                .await
                .unwrap()
                .status(),
            StatusCode::UNAUTHORIZED
        );
    }
    assert_eq!(
        call("GET", "/api/v1/nodes", "remote-admin", None)
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
}

/// Credentials derived from a URL hub peer reach the remote with the calling
/// node id and the link token, and never leak through the node listing.
#[tokio::test]
async fn hub_peer_link_token_dispatches_sessions() {
    let f = PeerFixture::new(
        json!([{"id":"dev-box","display_name":"Development","base_url":"http://127.0.0.1:1","token":"endpoint-secret"}]),
        |url| vec![peer(REMOTE_NODE, Some(url.into()), None)],
    )
    .await;
    let listing = f.nodes().await;
    assert!(!listing.to_string().contains(LINK_TOKEN));
    assert!(!listing.to_string().contains("endpoint-secret"));
    assert!(listing["nodes"].as_array().unwrap().len() >= 3);

    let response = f
        .call(
            "POST",
            &format!("/api/v1/nodes/{REMOTE_NODE}/sessions"),
            Some(json!({"backend_key":"codex"})),
        )
        .await;
    assert_eq!(response.status(), StatusCode::OK);
    let created: Value = response.json().await.unwrap();
    assert_eq!(created["id"], 42);
    assert_eq!(created["backend_key"], "codex");
    let seen = f.seen.lock().unwrap().clone();
    assert_eq!(seen.len(), 1, "the peer route hit the mock remote");
    assert_eq!(seen[0], (LOCAL_NODE.to_owned(), format!("Bearer {LINK_TOKEN}")));
}

/// A hub peer overrides the stale GUI endpoint's SSH credentials while the
/// unified host registry keeps the old endpoint id resolvable as an alias.
#[tokio::test]
async fn hub_peer_overrides_ssh_endpoint_and_keeps_old_id() {
    let f = PeerFixture::new(
        json!([{"id":"dev-box","display_name":"Development","ssh_host":"127.0.0.1","ssh_port":1,"ssh_remote_port":9870,"token":"endpoint-secret"}]),
        |_| {
            vec![peer(
                REMOTE_NODE,
                None,
                Some(SshConfig {
                    host: "127.0.0.1".into(),
                    port: 1,
                    remote_port: 46767,
                    config_file: None,
                }),
            )]
        },
    )
    .await;
    let listing = f.nodes().await;
    assert!(!listing.to_string().contains(LINK_TOKEN));
    assert!(!listing.to_string().contains("endpoint-secret"));
    let nodes = listing["nodes"].as_array().unwrap();
    assert_eq!(nodes.len(), 2, "ssh (host, port) merge kept one remote node");
    let remote = &nodes[1];
    assert_eq!(remote["node_id"], REMOTE_NODE);
    assert_eq!(remote["display_name"], "Development");
    let sources = remote["sources"].as_array().unwrap();
    assert!(sources.iter().any(|s| s == "unified_host"));
    assert!(sources.iter().any(|s| s == "hub_peer"));
    assert_eq!(remote["transports"]["ssh"]["remote_port"], 46767);
    assert_eq!(remote["preferred_transport"], "ssh");

    // Both names resolve to the same node: the SSH tunnel fails (port 1 is
    // closed), which is a 503, not the 404 of an unknown node.
    for name in ["dev-box", REMOTE_NODE] {
        assert_eq!(
            f.call("GET", &format!("/api/v1/nodes/{name}/backends"), None)
                .await
                .status(),
            StatusCode::SERVICE_UNAVAILABLE,
            "name {name} resolves"
        );
    }
    assert_eq!(
        f.call("GET", "/api/v1/nodes/no-such-node/backends", None)
            .await
            .status(),
        StatusCode::NOT_FOUND
    );
    assert!(f.seen.lock().unwrap().is_empty(), "ssh peer never used the URL mock");
}

/// A 401 from an un-upgraded remote is retried once with the GUI endpoint
/// credentials the hub peer displaced, so host upgrade order does not matter.
#[tokio::test]
async fn dispatch_401_retries_once_with_legacy_endpoint_token() {
    let f = PeerFixture::with_remote(
        |url| {
            json!([{"id":REMOTE_NODE,"display_name":"Old endpoint","base_url":url,"token":"endpoint-secret"}])
        },
        |url| vec![peer(REMOTE_NODE, Some(url.into()), None)],
        |seen| rejecting_remote(seen, StatusCode::UNAUTHORIZED),
    )
    .await;
    let listing = f.nodes().await;
    assert!(!listing.to_string().contains(LINK_TOKEN));
    assert!(!listing.to_string().contains("endpoint-secret"));

    let response = f
        .call(
            "POST",
            &format!("/api/v1/nodes/{REMOTE_NODE}/sessions"),
            Some(json!({"backend_key":"codex"})),
        )
        .await;
    assert_eq!(response.status(), StatusCode::OK);
    let created: Value = response.json().await.unwrap();
    assert_eq!(created["id"], 42);
    assert_eq!(created["backend_key"], "codex");
    assert_eq!(
        *f.seen.lock().unwrap(),
        vec![
            (LOCAL_NODE.to_owned(), format!("Bearer {LINK_TOKEN}")),
            (String::new(), "Bearer endpoint-secret".to_owned()),
        ]
    );
}

#[tokio::test]
async fn dispatch_401_without_legacy_credentials_is_not_retried() {
    let f = PeerFixture::with_remote(
        |_| json!([]),
        |url| vec![peer(REMOTE_NODE, Some(url.into()), None)],
        |seen| rejecting_remote(seen, StatusCode::UNAUTHORIZED),
    )
    .await;
    assert_eq!(
        f.call(
            "POST",
            &format!("/api/v1/nodes/{REMOTE_NODE}/sessions"),
            Some(json!({"backend_key":"codex"})),
        )
        .await
        .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        *f.seen.lock().unwrap(),
        vec![(LOCAL_NODE.to_owned(), format!("Bearer {LINK_TOKEN}"))]
    );
}

#[tokio::test]
async fn dispatch_non_401_errors_do_not_fall_back() {
    for status in [StatusCode::FORBIDDEN, StatusCode::INTERNAL_SERVER_ERROR] {
        let f = PeerFixture::with_remote(
            |url| {
                json!([{"id":REMOTE_NODE,"display_name":"Old endpoint","base_url":url,"token":"endpoint-secret"}])
            },
            |url| vec![peer(REMOTE_NODE, Some(url.into()), None)],
            |seen| rejecting_remote(seen, status),
        )
        .await;
        assert_eq!(
            f.call(
                "POST",
                &format!("/api/v1/nodes/{REMOTE_NODE}/sessions"),
                Some(json!({"backend_key":"codex"})),
            )
            .await
            .status(),
            status
        );
        assert_eq!(
            *f.seen.lock().unwrap(),
            vec![(LOCAL_NODE.to_owned(), format!("Bearer {LINK_TOKEN}"))],
            "no legacy retry on {status}"
        );
    }
}

/// A signed-in account relay contributes its devices even when the active
/// backend is a self-hosted sync server; Workers from that active backend are
/// merged in the same directory and both kinds can serve sessions.
#[tokio::test]
async fn inactive_account_relay_and_active_self_hosted_both_join_the_node_directory() {
    use std::sync::atomic::{AtomicBool, Ordering};

    let relay_rejects = Arc::new(AtomicBool::new(false));
    let rejects = Arc::clone(&relay_rejects);
    let relay = serve(
        Router::new()
            .route(
                "/api/v1/account/devices",
                get(move |headers: HeaderMap| {
                    let rejects = rejects.load(Ordering::Relaxed);
                    async move {
                        assert_eq!(headers["authorization"], "Bearer account-token");
                        if rejects {
                            return (
                                StatusCode::UNAUTHORIZED,
                                Json(json!({"detail": "invalid token"})),
                            )
                                .into_response();
                        }
                        Json(json!({"devices": [
                            {"device_id": "local-test", "name": "Local", "online": true},
                            {"device_id": "relay-laptop", "name": "Relay Laptop", "online": true},
                        ]}))
                        .into_response()
                    }
                }),
            )
            .route(
                "/api/v1/sessions",
                get(|headers: HeaderMap| async move {
                    assert_eq!(headers["authorization"], "Bearer account-token");
                    assert_eq!(headers["x-kode-device"], "relay-laptop");
                    Json(json!({"sessions": [{"id": 7}]}))
                }),
            ),
    )
    .await;
    let worker_rejects = Arc::new(AtomicBool::new(false));
    let rejects = Arc::clone(&worker_rejects);
    let sync = serve(
        Router::new()
            .route(
                "/api/v1/workers",
                get(move |headers: HeaderMap| {
                    let rejects = rejects.load(Ordering::Relaxed);
                    async move {
                        assert_eq!(headers["authorization"], "Bearer device");
                        if rejects {
                            return (StatusCode::UNAUTHORIZED, "invalid device token")
                                .into_response();
                        }
                        Json(json!({"workers": [
                            {"worker_id": "worker-self", "name": "Self Worker", "online": true},
                            {"worker_id": "worker-a", "name": "Worker A", "online": true},
                        ]}))
                        .into_response()
                    }
                }),
            )
            .route(
                "/api/v1/workers/worker-a/sessions",
                get(|headers: HeaderMap| async move {
                    assert_eq!(headers["authorization"], "Bearer monitor");
                    assert_eq!(headers["x-kode-worker-id"], "worker-a");
                    Json(json!({"sessions": [{"id": 17}]}))
                }),
            ),
    )
    .await;
    let config = json!({
        "installation_id": "local-test",
        "active_backend_id": "sync",
        "backends": [
            {
                "id": "acct", "name": "Account", "server_url": relay,
                "kind": "account_relay",
                "account": {
                    "issuer": "https://id.example.com", "email": "a@example.com",
                    "user_id": "alice", "access_token": "account-token",
                    "refresh_token": "r", "relay": relay,
                    "expires_at": 4102444800000u64,
                }
            },
            {
                "id": "sync", "name": "Sync", "server_url": sync,
                "kind": "self_hosted", "device_id": "worker-self",
                "device_token": "device", "monitor_token": "monitor",
            }
        ]
    });
    let f = Fixture::new("http://127.0.0.1:1", config).await;
    let listing = f.call("GET", "", None).await;
    assert_eq!(listing["source_errors"], json!([]));
    let nodes = listing["nodes"].as_array().unwrap();
    assert_eq!(nodes[0]["is_local"], true);
    assert!(nodes[0]["sources"]
        .as_array()
        .unwrap()
        .iter()
        .any(|s| s == "cloud_worker"));
    // The relay self id names the local node; the sync-server self id merges
    // into it as well, so neither becomes a separate (false) remote node.
    assert_eq!(nodes[0]["node_id"], "local-test");
    assert!(!nodes[1..]
        .iter()
        .any(|n| n["node_id"] == "local-test" || n["node_id"] == "worker-self"));
    let relay_node = nodes
        .iter()
        .find(|n| n["node_id"] == "relay-laptop")
        .expect("relay device in node directory");
    assert_eq!(relay_node["display_name"], "Relay Laptop");
    assert_eq!(relay_node["transports"]["cloud"]["kind"], "account_relay");
    assert_eq!(relay_node["preferred_transport"], "cloud");
    let worker_node = nodes
        .iter()
        .find(|n| n["node_id"] == "worker-a")
        .expect("self-hosted Worker in node directory");
    assert_eq!(worker_node["display_name"], "Worker A");
    assert_eq!(worker_node["transports"]["cloud"]["kind"], "sync_server");
    assert_eq!(worker_node["preferred_transport"], "cloud");
    assert_eq!(
        f.call("GET", "/relay-laptop/sessions", None).await["sessions"][0]["id"],
        7
    );
    assert_eq!(
        f.call("GET", "/worker-a/sessions", None).await["sessions"][0]["id"],
        17
    );

    relay_rejects.store(true, Ordering::Relaxed);
    let listing = f.call("GET", "", None).await;
    assert_eq!(
        listing["source_errors"],
        json!([{
            "source": "account_relay",
            "code": "auth_expired",
            "message": "Node directory authentication was rejected",
        }])
    );
    let nodes = listing["nodes"].as_array().unwrap();
    assert!(nodes[0]["is_local"] == true);
    assert!(nodes.iter().any(|node| node["node_id"] == "worker-a"));
    assert!(!nodes.iter().any(|node| node["node_id"] == "relay-laptop"));
    relay_rejects.store(false, Ordering::Relaxed);
    worker_rejects.store(true, Ordering::Relaxed);
    let listing = f.call("GET", "", None).await;
    assert_eq!(listing["source_errors"][0]["source"], "worker");
    assert_eq!(listing["source_errors"][0]["code"], "auth_expired");
}
