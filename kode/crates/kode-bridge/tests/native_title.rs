// Isolated process: no real CLI home, database or transcript is touched.
#![cfg(unix)]
use kode_bridge::messaging::native_title::{flush, persist};
use kode_core::session::{backend::transcript_snapshot, jsonl_tail::Backend};
use kode_core::{Config, Session};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::{collections::HashMap, fs, os::unix::fs::PermissionsExt, path::Path};

#[tokio::test]
async fn names_reach_native_stores_and_aliases_without_modifying_neighbor_sessions() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let id = "01900000-0000-7000-8000-000000000001";
    let project = root.join("project");
    fs::create_dir(&project).unwrap();
    // This test is the only one in its process.
    std::env::set_var("HOME", root);
    std::env::set_var("XDG_DATA_HOME", root.join("xdg"));
    std::env::set_var("KIMI_CODE_HOME", root.join(".kimi-code"));
    let mut config = Config::default().backends["codex"].clone();
    let save = |path: &Path, bytes: &[u8]| {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, bytes).unwrap();
    };
    for (key, backend) in [
        ("codebuddy", Backend::Codebuddy),
        ("claude", Backend::Claude),
        ("tclaude", Backend::Tclaude),
    ] {
        config.protocol = Some(key.into());
        let path = backend.session_path(&project, id).unwrap();
        assert!(!persist(&config, "alias", &project, id, "新名称")
            .await
            .unwrap());
        assert!(!path.exists());
        save(&path, b"{\"type\":\"user\",\"content\":\"original\"}\n");
        assert!(persist(&config, "alias", &project, id, "新名称")
            .await
            .unwrap());
        let first = fs::read(&path).unwrap();
        assert!(persist(&config, "alias", &project, id, "新名称")
            .await
            .unwrap());
        assert_eq!(fs::read(&path).unwrap(), first);
        let mut data = first;
        data.extend_from_slice(b"{\"type\":\"ai-title\",\"aiTitle\":\"delayed fallback\"}\n");
        fs::write(&path, data).unwrap();
        let reread = transcript_snapshot(&path);
        assert_eq!(reread.title.as_deref(), Some("新名称"));
        assert!(reread.native_title);
    }
    for (key, path) in [
        (
            "cursor",
            root.join(".cursor/chats/workspace")
                .join(id)
                .join("meta.json"),
        ),
        (
            "kimi",
            root.join(".kimi-code/sessions/workspace")
                .join(id)
                .join("state.json"),
        ),
    ] {
        config.protocol = Some(key.into());
        let mut metadata = json!({"cwd": project, "id": id, "title":"old", "extra":{"value":19}});
        save(&path, &serde_json::to_vec(&metadata).unwrap());
        fs::set_permissions(&path, fs::Permissions::from_mode(0o640)).unwrap();
        assert!(persist(&config, "alias", &project, id, "New title")
            .await
            .unwrap());
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o640
        );
        metadata["title"] = json!("New title");
        assert_eq!(
            serde_json::from_slice::<Value>(&fs::read(path).unwrap()).unwrap(),
            metadata
        );
    }
    let file = root.join("xdg/opencode/opencode.db");
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    let db = Connection::open(file).unwrap();
    db.execute_batch("CREATE TABLE session(id TEXT PRIMARY KEY,title TEXT); INSERT INTO session VALUES('other','original');").unwrap();
    db.execute("INSERT INTO session VALUES(?1,'old')", [id])
        .unwrap();
    config.protocol = Some("opencode".into());
    assert!(persist(&config, "alias", &project, id, "Renamed")
        .await
        .unwrap());
    assert_eq!(
        db.query_row("SELECT title FROM session WHERE id=?1", [id], |r| r
            .get::<_, String>(0))
            .unwrap(),
        "Renamed"
    );
    assert_eq!(
        db.query_row("SELECT title FROM session WHERE id='other'", [], |r| r
            .get::<_, String>(
            0
        ))
        .unwrap(),
        "original"
    );

    let wrapper = root.join("codex-wrapper");
    save(
        &wrapper,
        br#"#!/bin/sh
test "$1" = --profile && test "$2" = local && test "$3" = app-server || exit 1
read -r init
printf '%s\n' '{"id":1,"result":{}}'
read -r initialized
IFS= read -r request
printf '%s\n' "$request" > requested-rename.json
printf '%s\n' '{"id":2,"result":{}}'
"#,
    );
    fs::set_permissions(&wrapper, fs::Permissions::from_mode(0o700)).unwrap();
    config.protocol = Some("tcodex".into());
    config.command = wrapper.display().to_string();
    config.args = vec!["--profile".into(), "local".into()];
    let mut session =
        Session::structured(19, "alias", "wrapper", &project, id.into(), "test".into());
    session.backend_protocol = "tcodex".into();
    session.launch_config = config;
    session.session_id = None;
    session.state.pending_native_title = Some((None, "冷会话".into()));
    let sessions = std::sync::Arc::new(parking_lot::Mutex::new(HashMap::from([(19, session)])));
    flush(&sessions, 19).await.unwrap();
    let request_file = project.join("requested-rename.json");
    assert!(!request_file.exists());
    sessions.lock().get_mut(&19).unwrap().session_id = Some(id.to_owned());
    flush(&sessions, 19).await.unwrap();
    let request: Value = serde_json::from_slice(&fs::read(request_file).unwrap()).unwrap();
    assert_eq!(request["method"], "thread/name/set");
    assert_eq!(request["params"], json!({"threadId":id,"name":"冷会话"}));
    assert!(sessions.lock()[&19].state.pending_native_title.is_none());

    // Use the HTTP entry point used by other desktops to rename a native session.
    let ctx = kode_bridge::build_test_ctx(Config::default(), "fixture-token".into());
    ctx.sessions
        .lock()
        .insert(19, sessions.lock().remove(&19).unwrap());
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let url = format!(
        "http://{}/api/v1/sessions/19",
        listener.local_addr().unwrap()
    );
    let router = kode_bridge::build_router(ctx.clone());
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let client = reqwest::Client::new();
    assert_eq!(
        client
            .patch(&url)
            .json(&json!({"title":"未授权"}))
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    assert_eq!(
        client
            .patch(&url)
            .bearer_auth("fixture-token")
            .json(&json!({"title":"   "}))
            .send()
            .await
            .unwrap()
            .status(),
        400
    );
    assert!(client
        .patch(&url)
        .bearer_auth("fixture-token")
        .json(&json!({"title":"来自远端"}))
        .send()
        .await
        .unwrap()
        .status()
        .is_success());
    assert_eq!(ctx.sessions.lock()[&19].state.title, "来自远端");
    assert_eq!(
        serde_json::from_slice::<Value>(&fs::read(project.join("requested-rename.json")).unwrap())
            .unwrap()["params"]["name"],
        "来自远端"
    );
    server.abort();
}
