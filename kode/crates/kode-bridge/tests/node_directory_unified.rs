//! Unified node-directory endpoints: inventory/workspaces, capability
//! decoration and the `after_seq` history cursor.
use axum::{
    extract::Query,
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    routing::get,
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
    ctx: std::sync::Arc<kode_bridge::Ctx>,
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
            ctx,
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
    async fn raw(&self, path: &str) -> (StatusCode, Value) {
        let response = self
            .client
            .get(format!("{}/api/v1/nodes{path}", self.url))
            .bearer_auth("admin")
            .send()
            .await
            .unwrap();
        let status = response.status();
        let value: Value = response.json().await.unwrap();
        (status, value)
    }
}

/// A remote bridge speaking the `/api/v1/worker/inventory` + `/api/v1/workspaces`
/// conventions, an echo history endpoint and a decorated backends response.
async fn mock_remote() -> String {
    serve(
        Router::new()
            .route(
                "/api/v1/worker/inventory",
                get(|h: HeaderMap| async move {
                    assert_eq!(h["authorization"], "Bearer endpoint-secret");
                    Json(json!({
                        "worker": {"hostname": "remote.example"},
                        "capabilities": ["inventory.v1"],
                        "agents": [],
                    }))
                }),
            )
            .route(
                "/api/v1/workspaces",
                get(|| async {
                    Json(json!({"workspaces":[{"id":"ws1","path":"/srv/example","title":"Example"}]}))
                }),
            )
            .route(
                "/api/v1/backends",
                get(|| async {
                    Json(json!({"backends":[
                        {"key":"claude","display_name":"Claude"},
                        {"key":"mystery","capabilities":{"custom":true}}
                    ]}))
                }),
            )
            .route(
                "/api/v1/sessions/7/history",
                get(|Query(q): Query<HashMap<String, String>>| async move { Json(q) }),
            ),
    )
    .await
}

#[tokio::test]
async fn local_and_direct_inventory_workspaces_and_backends() {
    let f = Fixture::new(&mock_remote().await, json!({})).await;
    // Local inventory goes straight to worker_inventory::collect.
    let local = f.call("GET", "/local/inventory", None).await;
    assert!(local["worker"].is_object());
    assert!(local["observed_at"].is_u64());
    assert!(local["capabilities"]
        .as_array()
        .unwrap()
        .contains(&json!("backend.caps.v1")));
    assert_eq!(
        local["capabilities"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|c| *c == &json!("backend.caps.v1"))
            .count(),
        1
    );
    assert!(local["backends"].is_object());
    assert!(!local.to_string().contains("endpoint-secret"));
    // Local workspaces are the canonical registered catalog.
    let hub = kode_bridge::messaging::Hub::open(
        kode_bridge::messaging::Config {
            node_id: "local-test".into(),
            database: f._dir.path().join("hub.sqlite"),
            peers: vec![],
        },
        &f.ctx,
    )
    .unwrap();
    let hub_url = serve(hub.router()).await;
    let created: Value = f
        .client
        .post(format!("{hub_url}/api/v1/messaging/workbench/workspaces"))
        .bearer_auth("admin")
        .json(&json!({"action":"create","path":f._dir.path().to_str().unwrap()}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(created["workspace_id"].is_string(), "{created}");
    let workspaces = f.call("GET", "/local/workspaces", None).await;
    assert_eq!(workspaces["workspaces"].as_array().unwrap().len(), 1);
    assert_eq!(workspaces["workspaces"][0]["id"], created["workspace_id"]);
    assert_eq!(workspaces["node_id"], "local-test");
    assert!(!workspaces.to_string().contains("endpoint-secret"));
    // Direct transport proxies the inventory/workspaces conventions.
    let direct = f.call("GET", "/dev-box/inventory", None).await;
    assert_eq!(direct["worker"]["hostname"], "remote.example");
    assert!(!direct.to_string().contains("endpoint-secret"));
    let remote_workspaces = f.call("GET", "/dev-box/workspaces", None).await;
    assert_eq!(remote_workspaces["workspaces"][0]["path"], "/srv/example");
    assert_eq!(remote_workspaces["node_id"], "dev-box");
    // Capability decoration is additive and never overwrites existing values.
    let backends = f.call("GET", "/dev-box/backends", None).await;
    assert_eq!(backends["backends"][0]["display_name"], "Claude");
    assert_eq!(
        backends["backends"][0]["capabilities"]["plan_approval"],
        true
    );
    assert_eq!(
        backends["backends"][0]["capabilities"]["structured_acp"],
        false
    );
    assert_eq!(
        backends["backends"][1]["capabilities"],
        json!({"custom":true})
    );
}

#[tokio::test]
async fn read_node_session_history_passes_after_seq() {
    let f = Fixture::new(&mock_remote().await, json!({})).await;
    let ctx = kode_bridge::build_test_ctx(Default::default(), "admin".into());
    let (info, value) = kode_bridge::node_directory::read_node_session_history(
        &ctx,
        None,
        "dev-box",
        "7",
        Some(9),
        Some(2),
        Some(5),
        None,
    )
    .await
    .unwrap();
    assert_eq!(info.node_id, "dev-box");
    assert_eq!(info.preferred_transport, "direct");
    assert_eq!(value, json!({"from":"2","limit":"5","after_seq":"9"}));
    // The HTTP proxy path passes the cursor through untouched as well.
    assert_eq!(
        f.call(
            "GET",
            "/dev-box/sessions/7/history?from=2&limit=5&after_seq=9",
            None
        )
        .await,
        json!({"from":"2","limit":"5","after_seq":"9"})
    );
    let (_, legacy) = kode_bridge::node_directory::read_node_session_history(
        &ctx, None, "dev-box", "7", None, None, None, None,
    )
    .await
    .unwrap();
    assert_eq!(legacy, json!({}));
}

#[tokio::test]
async fn seq_cursor_rejection_falls_back_to_timestamp_cursor() {
    let remote = serve(Router::new().route(
        "/api/v1/sessions/7/history",
        get(|Query(q): Query<HashMap<String, String>>| async move {
            if q.contains_key("after_seq") {
                (
                    StatusCode::BAD_REQUEST,
                    Json(json!({"error":"unknown cursor"})),
                )
                    .into_response()
            } else {
                Json(json!({"events":[],"from":q.get("from")})).into_response()
            }
        }),
    ))
    .await;
    let _f = Fixture::new(&remote, json!({})).await;
    let ctx = kode_bridge::build_test_ctx(Default::default(), "admin".into());
    let (_, value) = kode_bridge::node_directory::read_node_session_history(
        &ctx,
        None,
        "dev-box",
        "7",
        Some(11),
        Some(3),
        None,
        None,
    )
    .await
    .unwrap();
    assert_eq!(value["degraded"], true);
    assert_eq!(value["legacy_fallback"], "node_history.timestamp_cursor");
    assert_eq!(value["cursor_seq"], 11);
    assert_eq!(value["from"], "3");
}

#[tokio::test]
async fn history_request_after_seq_is_optional_in_path() {
    use kode_bridge::remote_devices::{route, Request};
    let old: Request = serde_json::from_value(json!({
        "action":"history","device_id":"d","session_id":7,"from":2,"limit":5
    }))
    .unwrap();
    let (method, path, device, _) = route(old).unwrap();
    assert_eq!(method, reqwest::Method::GET);
    assert_eq!(path, "/api/v1/sessions/7/history?from=2&limit=5");
    assert_eq!(device.as_deref(), Some("d"));
    let (_, path, _, _) = route(Request::History {
        device_id: "d".into(),
        session_id: 7,
        from: Some(2),
        limit: Some(5),
        before: None,
        after_seq: Some(9),
    })
    .unwrap();
    assert_eq!(
        path,
        "/api/v1/sessions/7/history?from=2&limit=5&after_seq=9"
    );
    let tagged: Request = serde_json::from_value(json!({
        "action":"history","device_id":"d","session_id":7,"after_seq":9
    }))
    .unwrap();
    let (_, path, _, _) = route(tagged).unwrap();
    assert_eq!(
        path,
        "/api/v1/sessions/7/history?from=0&limit=1000&after_seq=9"
    );
}

#[tokio::test]
async fn unavailable_remote_inventory_and_workspaces_degrade_without_500() {
    let f = Fixture::new("http://127.0.0.1:1", json!({})).await;
    let (status, inventory) = f.raw("/dev-box/inventory").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(inventory["degraded"], true);
    assert_eq!(inventory["transport"], "direct");
    assert_eq!(inventory["node_id"], "dev-box");
    assert!(inventory["capabilities"].is_array());
    assert!(inventory["backends"].is_object());
    assert!(inventory["agents"].is_array());
    assert!(!inventory.to_string().contains("endpoint-secret"));
    let (status, workspaces) = f.raw("/dev-box/workspaces").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(workspaces["degraded"], true);
    assert_eq!(workspaces["workspaces"], json!([]));
    assert!(!workspaces.to_string().contains("endpoint-secret"));
    // Existing endpoints keep their routing and authorization behaviour.
    assert_eq!(
        f.client
            .get(format!("{}/api/v1/nodes/dev-box/inventory", f.url))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
}
