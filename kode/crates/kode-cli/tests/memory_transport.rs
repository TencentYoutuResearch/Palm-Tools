use serde_json::{json, Value};
use std::{
    io::{BufRead, BufReader, Write},
    process::{Command, Stdio},
};

#[test]
fn offline_memory_is_review_gated_and_durable() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let mut child = launch(root);
    let mut writer = child.stdin.take().unwrap();
    let mut reader = BufReader::new(child.stdout.take().unwrap()).lines();
    for (name, arguments) in [
        ("memory_search", json!({"query":"fixture"})),
        (
            "memory_propose",
            json!({"rule": "Use the fixture for transport tests", "why": "Verified by the fixture.","evidence":["fixture"]}),
        ),
    ] {
        writeln!(writer, "{}", json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":name,"arguments":arguments}})).unwrap();
        let row: Value = serde_json::from_str(&reader.next().unwrap().unwrap()).unwrap();
        assert!(
            row["error"].is_null() && row["result"]["isError"] != true,
            "{row}"
        );
    }
    drop(writer);
    assert!(child.wait().unwrap().success());
    let store = kode_memory::MemoryStore::open(root).unwrap();
    assert_eq!(store.list_pending().unwrap().len(), 1);
    let events = std::fs::read_to_string(root.join(".kode/metrics.jsonl")).unwrap();
    assert!(events.contains("mcp_transport_fallback") && events.contains("mcp_rtt_ms"));
}

fn launch(root: &std::path::Path) -> std::process::Child {
    std::fs::write(root.join("shared-mcp.json"), r#"{"backends":["codex"]}"#).unwrap();
    Command::new(env!("CARGO_BIN_EXE_kode"))
        .arg("--kode-session-mcp")
        .env("KODE_WORKBENCH_CONNECTION", root.join("missing.json"))
        .env("KODE_MEMORY_ROOT", root)
        .env("KODE_HOST", "1")
        .env("KODE_GUI_PROCESS_ID", "1")
        .env("KODE_SESSION_ID", "42")
        .env("KODE_BACKEND_KEY", "codex")
        .env("KODE_MEMORY_ENABLED", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn warm_calls_use_one_request_and_rebootstrap_on_unauthorized() {
    use axum::{http::StatusCode, Json, Router};
    use std::sync::{
        atomic::{AtomicUsize, Ordering::SeqCst},
        Arc,
    };
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    drop(kode_memory::MemoryStore::open(root).unwrap());
    std::fs::write(
        root.join("memory-runtime.json"),
        r#"{"shared_services_shadow":["codex"]}"#,
    )
    .unwrap();
    let credential = root.join("credential");
    std::fs::write(&credential, "fixture").unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    std::fs::write(
        root.join("missing.json"),
        json!({
            "url":format!("http://{}",listener.local_addr().unwrap()), "token_file":credential
        })
        .to_string(),
    )
    .unwrap();
    let calls = Arc::new(AtomicUsize::new(0));
    let count = calls.clone();
    let app = Router::new().fallback(move || {
        let n = count.fetch_add(1, SeqCst);
        async move {
            if n == 8 {
                return Err(StatusCode::UNAUTHORIZED);
            }
            Ok(Json(
                json!({"token":"fixture","memory_enabled":true,"hits":[]}),
            ))
        }
    });
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let mut child = launch(root);
    let mut writer = child.stdin.take().unwrap();
    let mut reader = BufReader::new(child.stdout.take().unwrap()).lines();
    for expected in [7, 8, 16] {
        writeln!(writer, "{}", json!({"id":1,"method":"tools/call","params":{"name":"memory_search","arguments":{"query":"fixture"}}})).unwrap();
        let row: Value = serde_json::from_str(&reader.next().unwrap().unwrap()).unwrap();
        assert!(
            row["result"]["content"].is_array() && row["result"]["isError"] != true,
            "{row}"
        );
        assert_eq!(calls.load(SeqCst), expected);
    }
    drop(writer);
    assert!(child.wait().unwrap().success());
    server.abort();
    let events = std::fs::read_to_string(root.join(".kode/metrics.jsonl")).unwrap();
    let comparisons = events
        .lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter(|row| row["kind"] == "memory_shadow")
        .collect::<Vec<_>>();
    assert_eq!(comparisons.len(), 3);
    assert!(comparisons.iter().all(|row| row["matched"] == true));
    assert!(!events.contains("fixture"));
}

#[test]
fn rollback_keeps_the_same_stdio_session_and_preserves_other_backends() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let config = root.join("memory-runtime.json");
    std::fs::write(
        &config,
        r#"{"shared_services_default":["codex","cursor"],"shared_services_shadow":["codex"]}"#,
    )
    .unwrap();
    let mut child = launch(root);
    let mut writer = child.stdin.take().unwrap();
    let mut reader = BufReader::new(child.stdout.take().unwrap()).lines();
    for n in 1..=4 {
        writeln!(writer, "{}", json!({"id":n,"method":"tools/call","params":{"name":"memory_search","arguments":{"query":"fixture"}}})).unwrap();
        let row: Value = serde_json::from_str(&reader.next().unwrap().unwrap()).unwrap();
        assert!(
            row["result"]["content"].is_array() && row["result"]["isError"] != true,
            "{row}"
        );
    }
    drop(writer);
    assert!(child.wait().unwrap().success());
    let flags: Value = serde_json::from_slice(&std::fs::read(config).unwrap()).unwrap();
    assert_eq!(flags["shared_services_default"], json!(["cursor"]));
    assert_eq!(flags["shared_services_shadow"], json!([]));
    let events = std::fs::read_to_string(root.join(".kode/metrics.jsonl")).unwrap();
    assert_eq!(events.matches("mcp_transport_fallback").count(), 3);
    assert_eq!(events.matches("shared_services_rollback").count(), 1);
}
