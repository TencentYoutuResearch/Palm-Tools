//! Exercise the installed CLI entry point against isolated SQLite and HTTP stores.
use std::{
    path::Path,
    process::Output,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};

use axum::{
    extract::Request,
    middleware::{self, Next},
};
use kode_bridge::messaging::{self, Hub, bots};
use serde_json::{Value, json};
use tokio::process::Command;

const TOKEN: &str = "isolated-test-token-with-at-least-32-bytes";

fn cli(root: &Path, port: u16) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_kode"));
    command
        .env_remove("KODE_GUI_RUNTIME")
        .env_remove("KODE_SPECOPS_BIN")
        .env_remove("KODE_HOST")
        .env("HOME", root)
        .env("USERPROFILE", root)
        .env(
            "KODE_WORKBENCH_CONNECTION",
            root.join("workbench-connection.json"),
        )
        .env("KODE_GUI_STATE_PATH", root.join("gui-state.json"))
        .env("KODE_UNIFIED_HOSTS_PATH", root.join("hosts.json"))
        .env("KODE_AGENT_HUB_HOME", root.join("agent-home"))
        .env("KODE_MEMORY_ROOT", root.join("memory"))
        .env("KODE_TOKEN", TOKEN)
        .env("KODE_BRIDGE_BIND", "127.0.0.1")
        .env("KODE_BRIDGE_PORT", port.to_string())
        .current_dir(root)
        .kill_on_drop(true);
    command
}

async fn output(root: &Path, port: u16, args: &[&str]) -> Output {
    tokio::time::timeout(
        std::time::Duration::from_secs(20),
        cli(root, port).args(args).output(),
    )
    .await
    .expect("CLI timed out")
    .unwrap()
}

async fn call(root: &Path, port: u16, args: &[&str]) -> Value {
    let result = output(root, port, args).await;
    assert!(
        result.status.success(),
        "{args:?}: {}",
        String::from_utf8_lossy(&result.stderr)
    );
    serde_json::from_slice(&result.stdout).unwrap()
}

async fn lifecycle(root: &Path, port: u16, online: bool) {
    let created = call(
        root,
        port,
        &[
            "--json",
            "bot",
            "create",
            "--name",
            "Build Partner",
            "--pinned",
            "--memory-enabled",
            "false",
            "--delegation-enabled",
            "true",
            "--persona",
            "Build the requested feature.",
            "--model",
            "example-model",
        ],
    )
    .await;
    let id = created["id"].as_str().unwrap();
    assert_eq!(created["pinned"], true);
    assert_eq!(created["memory"]["enabled"], false);
    assert!(root.join(".kode/plugins/bots").join(id).is_dir());
    let list = call(root, port, &["bots", "list", "--json"]).await;
    assert_eq!(list[0]["id"], id);
    for selector in [id, "Build Partner"] {
        let shown = call(root, port, &["partner", "show", selector, "--json"]).await;
        assert_eq!(shown["id"], id);
        assert_eq!(shown["schedules"], json!([]));
        if online {
            assert_eq!(shown["inferred_project_scopes"], json!([]));
            assert_eq!(shown["inferred_workspaces"], json!([]));
        }
    }
    let persona = root.join("persona.txt");
    std::fs::write(&persona, "Build from the updated brief.").unwrap();
    let updated = call(
        root,
        port,
        &[
            "bot",
            "update",
            id,
            "--persona-file",
            persona.to_str().unwrap(),
            "--notify-session",
            "false",
            "--clear-model",
            "--tagline",
            "Ready",
            "--json",
        ],
    )
    .await;
    assert!(updated["model"].is_null());
    assert_eq!(updated["persona"], "Build from the updated brief.");
    if online {
        assert_eq!(updated["banner"], "none");
    }
    let workspace = root.join("workspace");
    std::fs::create_dir(&workspace).unwrap();
    let path = workspace.to_str().unwrap();
    for action in ["add", "add", "remove"] {
        call(
            root,
            port,
            &["bot", "workspace", action, id, path, "--json"],
        )
        .await;
    }
    let rejected = output(
        root,
        port,
        &["bot", "workspace", "set-default", id, path, "--json"],
    )
    .await;
    assert!(
        !rejected.status.success(),
        "set-default to a project path must be rejected: {}",
        String::from_utf8_lossy(&rejected.stdout)
    );
    assert!(
        String::from_utf8_lossy(&rejected.stderr).contains("botHome")
            || String::from_utf8_lossy(&rejected.stderr).contains("default_cwd"),
        "unexpected stderr: {}",
        String::from_utf8_lossy(&rejected.stderr)
    );
    let workspaces = call(root, port, &["bot", "workspace", "list", id, "--json"]).await;
    assert_eq!(workspaces["workspaces"], json!([]));
    assert!(workspaces["default_cwd"].is_null());
    call(
        root,
        port,
        &[
            "bot",
            "role",
            "upsert",
            id,
            "--id",
            "review",
            "--name",
            "Review",
            "--description",
            "Review changes",
            "--backend",
            "codex",
            "--model",
            "example-model",
            "--reasoning-effort",
            "low",
            "--json",
        ],
    )
    .await;
    let roles = call(root, port, &["bot", "role", "list", id, "--json"]).await;
    assert_eq!(roles[0]["id"], "review");
    call(
        root,
        port,
        &["bot", "role", "remove", id, "--name", "Review", "--json"],
    )
    .await;
    let schedule = call(
        root,
        port,
        &[
            "bot",
            "schedule",
            "upsert",
            id,
            "--name",
            "Daily",
            "--cron",
            "0 9 * * *",
            "--instructions",
            "Write a summary",
            "--enabled",
            "false",
            "--json",
        ],
    )
    .await;
    let schedules = call(root, port, &["bot", "schedule", "list", id, "--json"]).await;
    assert_eq!(schedules[0]["enabled"], false);
    assert_eq!(schedules[0]["cron"], "0 9 * * *");
    call(
        root,
        port,
        &[
            "bot",
            "schedule",
            "remove",
            id,
            "--id",
            schedule["id"].as_str().unwrap(),
            "--json",
        ],
    )
    .await;
    let definition = root.join("partner.json");
    let result = output(
        root,
        port,
        &["bot", "export", id, "-o", definition.to_str().unwrap()],
    )
    .await;
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    let mut saved: Value = serde_json::from_slice(&std::fs::read(&definition).unwrap()).unwrap();
    assert!(saved.get("main_session").is_none());
    saved["tagline"] = json!("Applied");
    let evolution = json!({"charter":"Check test coverage","trust_overrides":{"test_gap":"L2"}});
    saved["evolution"] = evolution.clone();
    std::fs::write(&definition, serde_json::to_vec(&saved).unwrap()).unwrap();
    for _ in 0..2 {
        let applied = call(
            root,
            port,
            &["bot", "apply", "-f", definition.to_str().unwrap(), "--json"],
        )
        .await;
        assert_eq!(applied["id"], id);
        assert_eq!(applied["tagline"], "Applied");
    }
    let shown = call(root, port, &["bot", "show", id, "--json"]).await;
    assert_eq!(shown["evolution"]["charter"], evolution["charter"]);
    let updated = call(root, port, &["bot", "update", id, "--tagline", "Updated",
        "--notify-session", "false", "--json"]).await;
    assert_eq!(updated["evolution"], shown["evolution"]);
    saved["id"] = json!("");
    saved["name"] = json!("From stdin");
    let mut child = cli(root, port)
        .args(["bot", "apply", "-f", "-", "--json"])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    use tokio::io::AsyncWriteExt;
    child
        .stdin
        .take()
        .unwrap()
        .write_all(&serde_json::to_vec(&saved).unwrap())
        .await
        .unwrap();
    let imported_output = child.wait_with_output().await.unwrap();
    assert!(
        imported_output.status.success(),
        "{}",
        String::from_utf8_lossy(&imported_output.stderr)
    );
    let imported: Value = serde_json::from_slice(&imported_output.stdout).unwrap();
    assert_eq!(imported["name"], "From stdin");
    assert_ne!(imported["id"], id);
    call(
        root,
        port,
        &[
            "bot",
            "delete",
            imported["id"].as_str().unwrap(),
            "--yes",
            "--json",
        ],
    )
    .await;
    let second = call(
        root,
        port,
        &["bot", "create", "--name", "Build Partner", "--json"],
    )
    .await;
    let ambiguous = output(root, port, &["bot", "show", "Build Partner"]).await;
    assert!(!ambiguous.status.success());
    let error = String::from_utf8_lossy(&ambiguous.stderr);
    assert!(
        error.contains("ambiguous")
            && error.contains(id)
            && error.contains(second["id"].as_str().unwrap())
    );
    assert!(
        !output(root, port, &["bot", "delete", id])
            .await
            .status
            .success()
    );
    call(root, port, &["bot", "delete", id, "--yes", "--json"]).await;
    call(
        root,
        port,
        &[
            "bot",
            "delete",
            second["id"].as_str().unwrap(),
            "--yes",
            "--json",
        ],
    )
    .await;
    assert_eq!(
        call(root, port, &["bot", "list", "--json"]).await,
        json!([])
    );
}

#[tokio::test]
async fn offline_lifecycle() {
    let root = tempfile::tempdir().unwrap();
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    drop(listener);
    // Windows uses the OS profile directory even with USERPROFILE overridden.
    // Seed the roster's own home root before creating any partners there.
    #[cfg(windows)]
    {
        let ctx =
            kode_bridge::build_runtime_ctx(kode_core::config::Config::default(), TOKEN.to_owned());
        let hub = Hub::open(
            messaging::Config {
                node_id: "local".into(),
                database: root.path().join("workbench.sqlite"),
                peers: vec![],
            },
            &ctx,
        )
        .unwrap();
        bots::change(
            &hub,
            bots::Change::SetRoot {
                root: Some(
                    root.path()
                        .join(".kode/plugins/bots")
                        .to_string_lossy()
                        .into_owned(),
                ),
            },
        )
        .unwrap();
    }
    lifecycle(root.path(), port, false).await;
    assert!(root.path().join("workbench.sqlite").exists());
}

#[tokio::test]
async fn bridge_lifecycle_and_conflict_retry() {
    let root = tempfile::tempdir().unwrap();
    let ctx = kode_bridge::build_runtime_ctx(
        kode_core::config::Config::default(),
        "primary-test-admin-token".to_owned(),
    );
    ctx.runtimes.add_admin_token(TOKEN.to_owned());
    let hub = Hub::open(
        messaging::Config {
            node_id: "test-node".into(),
            database: root.path().join("workbench.sqlite"),
            peers: vec![],
        },
        &ctx,
    )
    .unwrap();
    bots::change(
        &hub,
        bots::Change::SetRoot {
            root: Some(
                root.path()
                    .join(".kode/plugins/bots")
                    .to_string_lossy()
                    .into_owned(),
            ),
        },
    )
    .unwrap();
    let raced = Arc::new(AtomicUsize::new(0));
    let trigger = raced.clone();
    let concurrent = hub.clone();
    let router = hub
        .router()
        .layer(middleware::from_fn(move |req: Request, next: Next| {
            let trigger = trigger.clone();
            let concurrent = concurrent.clone();
            async move {
                if req.method() == axum::http::Method::POST
                    && req.uri().path() == kode_relay_protocol::BOT_ROSTER_PATH
                    && trigger.fetch_add(1, Ordering::SeqCst) == 2
                {
                    let (_, roster) = bots::roster(&concurrent).unwrap();
                    if let Some(bot) = roster.bots.first() {
                        if bot.model.is_some() {
                            let mut bot = bot.clone();
                            bot.banner = Some("none".into());
                            bots::change(&concurrent, bots::Change::Upsert { bot }).unwrap();
                        }
                    }
                }
                next.run(req).await
            }
        }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    lifecycle(root.path(), port, true).await;
    let bot = call(
        root.path(),
        port,
        &["bot", "create", "--name", "Legacy pin", "--json"],
    )
    .await;
    let invalid = reqwest::Client::new()
        .post(format!("http://127.0.0.1:{port}{}", kode_relay_protocol::BOT_ROSTER_PATH))
        .bearer_auth(TOKEN)
        .json(&json!({"action":"upsert","bot":{
            "id":bot["id"], "name":"Legacy pin", "backend_key":"codex", "future_read_only":true
        }}))
        .send().await.unwrap();
    assert_eq!(invalid.status(), reqwest::StatusCode::BAD_REQUEST);
    assert!(invalid.text().await.unwrap().contains("future_read_only"));
    let pin: Value = reqwest::Client::new()
        .post(format!(
            "http://127.0.0.1:{port}{}",
            kode_relay_protocol::BOT_ROSTER_PATH
        ))
        .bearer_auth(TOKEN)
        .json(&json!({"action":"set_pinned","id":bot["id"],"pinned":true}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(pin["bots"][0]["pinned"], true);

    assert!(raced.load(Ordering::SeqCst) > 3);
    server.abort();
}
