use axum::{
    extract::Query,
    http::HeaderMap,
    routing::{get, post},
    Json, Router,
};
use serde_json::{json, Value};
use std::{collections::HashMap, net::Ipv4Addr};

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
