//! Exercise the mobile REST surface over the real desktop WebSocket transport.
use super::*;
use tokio_tungstenite::tungstenite::{client::IntoClientRequest, http::HeaderValue};

#[tokio::test]
async fn setup_requests_are_scoped_and_creates_are_not_replayed() {
    let dir = tempfile::tempdir().unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let origin = format!("http://{addr}");
    let state = ServerState::open(ServerConfig {
        database_path: dir.path().join("sync.db"),
        public_url: origin.clone(),
    })
    .unwrap();
    for device in ["desktop", "other"] {
        let db = state.inner.db.lock();
        db.execute("INSERT INTO devices(id,installation_id,name,token_hash,created_at,last_seen_at) VALUES(?1,?1,?1,?2,1,1)", params![device, token_hash(&format!("device-{device}"))]).unwrap();
        db.execute("INSERT INTO bindings(id,device_id,mobile_name,token_hash,scopes_json,created_at) VALUES(?1,?1,'phone',?2,?3,1)", params![device, token_hash(device), serde_json::to_string(&MONITOR_SCOPES).unwrap()]).unwrap();
    }
    let router = build_router(state.clone());
    let server = tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });
    let client = reqwest::Client::new();
    let mut ws_req = format!("ws://{addr}/api/v1/agent/ws?device_id=desktop")
        .into_client_request()
        .unwrap();
    ws_req.headers_mut().insert(
        "Authorization",
        HeaderValue::from_static("Bearer device-desktop"),
    );
    let (mut agent, _) = tokio_tungstenite::connect_async(ws_req).await.unwrap();
    agent.next().await.unwrap().unwrap(); // server.hello

    // No token and another bound, offline device cannot reach this desktop.
    assert_eq!(
        client
            .get(format!("{origin}/api/v1/backends"))
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    assert_eq!(
        client
            .get(format!("{origin}/api/v1/backends"))
            .bearer_auth("other")
            .send()
            .await
            .unwrap()
            .status(),
        409
    );

    for (path, kind, payload, result) in [
        (
            "/api/v1/messaging/workbench/bots",
            "bot_roster",
            json!({}),
            json!({"revision":2,"bots":[{"id":"fox","avatar_image":{
                "id":"0123456789abcdef0123456789abcdef","mime":"image/webp","size":68
            }}]}),
        ),
        (
            "/api/v1/backends",
            "backends",
            json!({}),
            json!({"home":"/workspace","backends":[{"key":"codex","model_flag":"--model"}]}),
        ),
        (
            "/api/v1/backends/codex/models",
            "models",
            json!({"backend_key":"codex"}),
            json!({"models":[{"id":"test-model","label":"Test model"}],"custom_allowed":true}),
        ),
        (
            "/api/v1/fs/list?path=%2Fworkspace&show_hidden=true",
            "directories",
            json!({"path":"/workspace","show_hidden":true}),
            json!({"path":"/workspace","parent":"/","entries":[]}),
        ),
        (
            "/api/v1/memory/search?q=palm&scope=global&top_k=3",
            "memory_search",
            json!({"q":"palm","scope":"global","top_k":3}),
            json!({"hits":[],"items":[]}),
        ),
        (
            "/api/v1/images/0123456789abcdef0123456789abcdef?offset=4",
            "image",
            json!({"id":"0123456789abcdef0123456789abcdef","offset":4}),
            json!({"id":"0123456789abcdef0123456789abcdef","mime":"image/png","size":5,"offset":4,"data":"YQ==","complete":true}),
        ),
    ] {
        let req = client.get(format!("{origin}{path}")).bearer_auth("desktop");
        let call = tokio::spawn(async move { req.send().await.unwrap() });
        let frame: Value =
            serde_json::from_str(agent.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(frame["type"], "setup.request");
        assert_eq!(frame["kind"], kind);
        assert_eq!(frame["payload"], payload);
        // A different device cannot consume or satisfy the pending request.
        mobile_setup::complete(
            &state,
            "other",
            frame["request_id"].as_str().unwrap(),
            "boot",
            200,
            json!({"wrong":true}),
        )
        .unwrap();
        agent.send(tokio_tungstenite::tungstenite::Message::Text(json!({"type":"setup.result","request_id":frame["request_id"],"boot_id":"boot","status":200,"body":result}).to_string())).await.unwrap();
        let response = call.await.unwrap();
        assert_eq!(response.status(), 200);
        assert_eq!(response.json::<Value>().await.unwrap(), result);
    }
    let quota_url = format!("{origin}/api/v1/model-quota?force=1");
    assert_eq!(client.get(&quota_url).send().await.unwrap().status(), 401);
    let request = client.get(quota_url).bearer_auth("desktop");
    let call = tokio::spawn(async move { request.send().await.unwrap() });
    let frame: Value =
        serde_json::from_str(agent.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
    assert_eq!(frame["kind"], kode_relay_protocol::SETUP_KIND_MODEL_QUOTA);
    assert_eq!(frame["payload"], json!({"force": 1}));
    let snapshot = json!({"fetched_at_ms": 123, "backends": []});
    agent.send(tokio_tungstenite::tungstenite::Message::Text(json!({
        "type":"setup.result","request_id":frame["request_id"],"boot_id":"boot","status":200,"body":snapshot
    }).to_string())).await.unwrap();
    assert_eq!(call.await.unwrap().json::<Value>().await.unwrap(), snapshot);

    let body = json!({"backend_key":"codex","cwd":"/workspace","model":"test-model","permission_mode":"bypass"});
    let req = client
        .post(format!("{origin}/api/v1/sessions"))
        .bearer_auth("desktop")
        .header("Idempotency-Key", "create-1")
        .json(&body);
    let call = tokio::spawn(async move { req.send().await.unwrap() });
    let frame: Value =
        serde_json::from_str(agent.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
    assert_eq!(frame["kind"], "create_session");
    assert_eq!(frame["payload"], body);
    // While creation is in flight, retry checks the receipt without dispatch.
    assert_eq!(
        client
            .post(format!("{origin}/api/v1/sessions"))
            .bearer_auth("desktop")
            .header("Idempotency-Key", "create-1")
            .json(&body)
            .send()
            .await
            .unwrap()
            .status(),
        202
    );
    let dto = json!({"id":99,"backend_key":"codex","cwd":"/workspace","model":"test-model","status":"idle","tokens":{}});
    agent.send(tokio_tungstenite::tungstenite::Message::Text(json!({"type":"setup.result","request_id":frame["request_id"],"boot_id":"boot","status":200,"body":dto}).to_string())).await.unwrap();
    let response = call.await.unwrap();
    assert_eq!(response.status(), 200);
    let created: Value = response.json().await.unwrap();
    assert_ne!(created["id"], 99); // cloud ID, never desktop local ID
    let download = format!(
        "{origin}/api/v1/sessions/{}/fs-download?path=file&offset=4&chunk=true", created["id"]
    );
    let denied = client.get(&download).bearer_auth("other").send().await.unwrap();
    assert_eq!(denied.status(), 404);
    let req = client.get(download).bearer_auth("desktop");
    let call = tokio::spawn(async move { req.send().await.unwrap() });
    let frame: Value =
        serde_json::from_str(agent.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
    assert_eq!(frame["kind"], kode_relay_protocol::SETUP_KIND_FILE_PREVIEW);
    assert_eq!(frame["payload"], json!({
        "local_session_id":99,"path":"file","operation":"download","media":true,
        "local_only":true,"offset":4,"archive_id":null
    }));
    let chunk = json!({"offset":4,"size":5,"data":"YQ==","complete":true,"mime":"application/octet-stream"});
    agent.send(tokio_tungstenite::tungstenite::Message::Text(json!({
        "type":"setup.result","request_id":frame["request_id"],"boot_id":"boot","status":200,"body":chunk
    }).to_string())).await.unwrap();
    assert_eq!(call.await.unwrap().json::<Value>().await.unwrap(), chunk);
    let media = format!("{origin}/api/v1/sessions/{}/media?path=clip.mp4", created["id"]);
    let etag = kode_relay_protocol::media::weak_etag(100, "1.00000000").unwrap();
    for (req, offset, data, stat_only, status) in [
        (client.get(&media).header("Range", "bytes=98-99"), 98, Some("eXo="), false, 206),
        (client.head(&media), 0, None, true, 200),
        (client.get(&media).header("If-None-Match", &etag), 0, None, true, 304),
    ] {
        let call = tokio::spawn(async move { req.bearer_auth("desktop").send().await.unwrap() });
        let frame: Value =
            serde_json::from_str(agent.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(frame["kind"], kode_relay_protocol::SETUP_KIND_FILE_PREVIEW);
        let payload = &frame["payload"];
        assert_eq!(payload["local_session_id"], 99);
        assert_eq!(payload["offset"], offset);
        let mut body = json!({"size":100,"mime":"video/mp4","mtime":"1.00000000"});
        if stat_only {
            assert_eq!(payload["operation"], "stat");
            body["kind"] = json!("video");
            body["mtime"] = Value::Null;
            body["mtimeMs"] = json!(1000);
            body["etag"] = json!(etag);
            assert!(payload.get("chunk_limit").is_none());
        } else {
            assert_eq!(payload["chunk_limit"], 2);
            body["offset"] = json!(offset);
            body["data"] = json!(data.unwrap());
        }
        agent.send(tokio_tungstenite::tungstenite::Message::Text(json!({
            "type":"setup.result","request_id":frame["request_id"],"boot_id":"boot","status":200,"body":body
        }).to_string())).await.unwrap();
        let response = call.await.unwrap();
        assert_eq!(response.status(), status);
        assert_eq!(response.headers()["etag"], etag);
        if stat_only {
            assert!(response.bytes().await.unwrap().is_empty());
        } else {
            assert_eq!(response.headers()["content-range"], "bytes 98-99/100");
            assert_eq!(response.bytes().await.unwrap(), &b"yz"[..]);
        }
    }
    let replay: Value = client
        .post(format!("{origin}/api/v1/sessions"))
        .bearer_auth("desktop")
        .header("Idempotency-Key", "create-1")
        .json(&body)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(replay, created);
    assert!(
        tokio::time::timeout(Duration::from_millis(50), agent.next())
            .await
            .is_err()
    );
    let list: Value = client
        .get(format!("{origin}/api/v1/sessions"))
        .bearer_auth("desktop")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(list["sessions"][0], created);
    assert_eq!(
        client
            .post(format!("{origin}/api/v1/sessions"))
            .bearer_auth("desktop")
            .header("Idempotency-Key", "create-1")
            .json(&json!({"backend_key":"claude"}))
            .send()
            .await
            .unwrap()
            .status(),
        409
    );
    assert_eq!(
        client
            .post(format!("{origin}/api/v1/sessions"))
            .bearer_auth("desktop")
            .header("Idempotency-Key", "bad")
            .json(&json!({"backend_key":"codex","extra_args":["--unsafe"]}))
            .send()
            .await
            .unwrap()
            .status(),
        422
    );
    assert_eq!(
        client
            .post(format!("{origin}/api/v1/sessions"))
            .bearer_auth("desktop")
            .header("Idempotency-Key", "bad-mode")
            .json(&json!({"backend_key":"codex","permission_mode":"--yolo"}))
            .send()
            .await
            .unwrap()
            .status(),
        400
    );
    // Durable dispatch can retry against the execution-side receipt after an
    // uncertain worker response. Legacy POST above keeps its original contract.
    let dispatch_key = "dispatch-create-test";
    let dispatch = || client
        .put(format!("{origin}/api/v1/sessions"))
        .bearer_auth("desktop")
        .header("Idempotency-Key", dispatch_key)
        .json(&json!({"backend_key":"codex","title":"Retry me","prompt":"Do the task"}));
    assert_eq!(dispatch().send().await.unwrap().status(), 409);
    state.inner.agents.lock().get_mut("desktop").unwrap().capabilities
        .push(kode_relay_protocol::FEATURE_DISPATCH_CREATE.into());
    let req = dispatch();
    let first = tokio::spawn(async move { req.send().await.unwrap() });
    let frame: Value = serde_json::from_str(agent.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
    assert_eq!(frame["payload"]["idempotency_key"], dispatch_key);
    assert_eq!(frame["payload"]["prompt"], "Do the task");
    let request_id = frame["request_id"].as_str().unwrap();
    mobile_setup::complete(&state, "desktop", request_id, "boot", 504, json!({"error":"creation_unconfirmed"})).unwrap();
    assert_eq!(first.await.unwrap().status(), 504);

    let req = dispatch();
    let second = tokio::spawn(async move { req.send().await.unwrap() });
    let retry: Value = serde_json::from_str(agent.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
    assert_eq!(retry["request_id"], request_id);
    assert_eq!(retry["payload"], frame["payload"]);
    mobile_setup::complete(&state, "desktop", request_id, "boot", 200, json!({
        "id": 100, "runtime_session_id": "child-exact", "backend_key": "codex", "status": "idle",
    })).unwrap();
    let receipt: Value = second.await.unwrap().json().await.unwrap();
    state.inner.agents.lock().remove("desktop");
    let cached: Value = dispatch().send().await.unwrap().json().await.unwrap();
    assert_eq!(receipt["runtime_session_id"], "child-exact");
    assert_eq!(cached, receipt);

    // A receipt survives a server restart and does not need an online desktop.
    let reopened = ServerState::open(ServerConfig {
        database_path: dir.path().join("sync.db"),
        public_url: origin,
    })
    .unwrap();
    assert_eq!(
        reopened
            .inner
            .db
            .lock()
            .query_row(
                "SELECT status_code FROM session_creates WHERE idempotency_key='create-1'",
                [],
                |row| row.get::<_, u16>(0)
            )
            .unwrap(),
        200
    );
    assert!(state.inner.setup_pending.lock().is_empty());
    server.abort();
}
