//! End-to-end tests for Kode CLI, DSH, and Mobile coexistence:
//! 1. Unified `/api/v1/*` surface on `--kode-workbench-server` / `kode-session-server`.
//! 2. Mode-aware direct session placement (`view` -> `dsh`, `dsh`-only -> `dsh`).
//! 3. Transparent multi-turn forwarding across `tui <-> dsh` runtime migration
//!    for old numeric IDs, GUI `native_runtime_id`, and `session_uuid`s.
//! 4. In-flight runtime switch debounce (waiting for target runtime publication).

use kode_bridge::{
    bridge_service, build_runtime_ctx, host_discovery,
    messaging::{Config as MessagingConfig, Hub},
    mobile_setup,
    runtime::Publication,
};
use kode_core::config::Config;
use serde_json::{json, Value};
use std::{
    path::Path,
    sync::{Arc, Mutex as StdMutex},
    time::Duration,
};
use tokio::sync::Mutex as AsyncMutex;

static ENV_LOCK: AsyncMutex<()> = AsyncMutex::const_new(());

struct ScopedEnv {
    saved: Vec<(&'static str, Option<std::ffi::OsString>)>,
}

impl ScopedEnv {
    fn set(vars: &[(&'static str, &Path)]) -> Self {
        let mut saved = Vec::with_capacity(vars.len());
        for (key, val) in vars {
            saved.push((*key, std::env::var_os(key)));
            std::env::set_var(key, val);
        }
        Self { saved }
    }
}

impl Drop for ScopedEnv {
    fn drop(&mut self) {
        for (key, prev) in self.saved.drain(..) {
            match prev {
                Some(val) => std::env::set_var(key, val),
                None => std::env::remove_var(key),
            }
        }
    }
}

struct WorkbenchProcess(u32);
impl Drop for WorkbenchProcess {
    fn drop(&mut self) {
        #[cfg(unix)]
        let _ = std::process::Command::new("kill")
            .args(["-INT", &self.0.to_string()])
            .status();
        #[cfg(windows)]
        let _ = std::process::Command::new("taskkill")
            .args(["/PID", &self.0.to_string(), "/T", "/F"])
            .status();
    }
}

async fn spawn_inproc_workbench(
    dir: &Path,
    token: &str,
) -> (Arc<kode_bridge::Ctx>, Arc<Hub>, String, tokio::task::AbortHandle) {
    let ctx = build_runtime_ctx(Config::default(), token.to_owned());
    let hub = Hub::open(
        MessagingConfig {
            node_id: "test-workbench".into(),
            database: dir.join("workbench.sqlite"),
            peers: Vec::new(),
        },
        &ctx,
    )
    .unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    *ctx.listen_addr.lock() = Some(addr);
    std::env::set_var("KODE_MESSAGING_CONFIG", "");
    std::env::remove_var("KODE_MESSAGING_CONFIG");
    let router = kode_bridge::build_router(ctx.clone()).merge(hub.router());
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, bridge_service(router)).await;
    });
    (ctx, hub, format!("http://{addr}"), server.abort_handle())
}

#[tokio::test]
async fn workbench_server_exposes_unified_bridge_sessions_reload_and_discovery() {
    let root = tempfile::tempdir().unwrap();
    let conn_file = root.path().join("workbench-connection.json");
    let state_file = root.path().join("state.json");
    let cloud_file = root.path().join("cloud-sync.json");
    let mem_dir = root.path().join("memory");
    std::fs::create_dir_all(&mem_dir).unwrap();

    let mut cmd = tokio::process::Command::new(env!("CARGO_BIN_EXE_kode"));
    cmd.arg("--kode-workbench-server")
        .args(["--bootstrap-workbench", "--connection-file"])
        .arg(&conn_file)
        .arg("--legacy-deployment")
        .arg(root.path().join("legacy/deployment.json"))
        .args([
            "--local-node",
            "coexistence-node",
            "--link-token",
            "link-token-with-at-least-32-bytes-abcd",
        ])
        .env("KODE_WORKBENCH_CONNECTION", &conn_file)
        .env("KODE_GUI_STATE_PATH", &state_file)
        .env("KODE_CLOUD_SYNC_CONFIG", &cloud_file)
        .env("KODE_MEMORY_ROOT", &mem_dir)
        .kill_on_drop(true);

    let out = tokio::time::timeout(Duration::from_secs(60), cmd.output())
        .await
        .expect("bootstrap timed out")
        .unwrap();
    assert!(
        out.status.success(),
        "bootstrap failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );

    let (origin, token, _) = host_discovery::read_connection_with_token(&conn_file)
        .unwrap()
        .expect("connection file should exist");
    let client = reqwest::Client::new();
    let node: Value = client
        .get(format!("{origin}/api/v1/messaging/node"))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let _proc = WorkbenchProcess(node["pid"].as_u64().unwrap() as u32);

    // Discovery helper finds this exact workbench instance.
    let discovered = {
        let _guard = ENV_LOCK.lock().await;
        let _env = ScopedEnv::set(&[("KODE_WORKBENCH_CONNECTION", &conn_file)]);
        host_discovery::discover_workbench_bridge().await
    }
    .expect("workbench bridge should be discovered");
    assert_eq!(discovered.0, origin);
    assert_eq!(discovered.1, token);

    // Unified `/api/v1/*` endpoints work directly on the workbench server!
    let status: Value = client
        .get(format!("{origin}/api/v1/host/status"))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(status["server"], "online");

    std::fs::write(
        &cloud_file,
        json!({ "installation_id": "test-install-1" }).to_string(),
    )
    .unwrap();
    let reload: Value = client
        .post(format!("{origin}/api/v1/host/reload"))
        .bearer_auth(&token)
        .json(&json!({}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(reload["ok"], true);

    let sessions: Value = client
        .get(format!("{origin}/api/v1/sessions"))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(sessions["sessions"], json!([]));

    let pending: Value = client
        .get(format!("{origin}/api/v1/memory/pending"))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(pending.is_object() || pending.is_array());
}

#[tokio::test]
async fn view_mode_creates_directly_in_dsh_and_drives_multi_turn_commands() {
    let dir = tempfile::tempdir().unwrap();
    let state_file = dir.path().join("state.json");
    std::fs::write(&state_file, r#"{"session_view":"view"}"#).unwrap();
    let workdir = dir.path().join("repo");
    std::fs::create_dir_all(&workdir).unwrap();

    let token = "admin-token-for-view-mode-test-1234567890";
    let (ctx, _hub, base_url, _abort) = spawn_inproc_workbench(dir.path(), token).await;

    // Register both `gui` and `dsh` as online; because `session_view == "view"`,
    // `auto` placement MUST pick `dsh` directly without touching `gui`!
    ctx.runtimes
        .publish(
            &ctx,
            serde_json::from_value::<Publication>(json!({
                "runtime": "gui",
                "boot_id": "gui-boot-1",
                "sessions": []
            }))
            .unwrap(),
        )
        .unwrap();
    ctx.runtimes
        .publish(
            &ctx,
            serde_json::from_value::<Publication>(json!({
                "runtime": "dsh",
                "boot_id": "dsh-boot-1",
                "sessions": []
            }))
            .unwrap(),
        )
        .unwrap();

    // Simulated DSH runtime worker loop (`claim` -> `publish` -> `settle`).
    let worker_ctx = ctx.clone();
    let received_inputs = Arc::new(StdMutex::new(Vec::<String>::new()));
    let received_answers = Arc::new(StdMutex::new(Vec::<Value>::new()));
    let inputs_clone = received_inputs.clone();
    let answers_clone = received_answers.clone();

    // A GUI runtime only answers the catalogue probe; in `view` mode auto
    // placement must still pick dsh even though both runtimes are online.
    let gui_ctx = ctx.clone();
    let gui_worker = tokio::spawn(async move {
        loop {
            let claimed = gui_ctx
                .runtimes
                .claim_wait("gui", "gui-boot-1", Duration::from_millis(200))
                .await
                .unwrap();
            let Some(cmds) = claimed["commands"].as_array() else {
                continue;
            };
            for cmd in cmds {
                if cmd["kind"] != "backends" {
                    continue;
                }
                gui_ctx
                    .runtimes
                    .settle(
                        "gui",
                        "gui-boot-1",
                        cmd["id"].as_str().unwrap(),
                        json!({"value": {"backends": [{
                            "key": "gui:claude", "display_name": "Claude · Kode",
                            "enabled": true, "model_flag": "--model"
                        }]}}),
                    )
                    .unwrap();
            }
        }
    });

    let dsh_worker = tokio::spawn(async move {
        let mut current_sid = String::new();
        'worker: loop {
            let claimed = worker_ctx
                .runtimes
                .claim_wait("dsh", "dsh-boot-1", Duration::from_millis(200))
                .await
                .unwrap();
            let Some(cmds) = claimed["commands"].as_array() else {
                continue;
            };
            for cmd in cmds {
                let cmd_id = cmd["id"].as_str().unwrap().to_owned();
                let kind = cmd["kind"].as_str().unwrap();
                match kind {
                    "backends" => {
                        // Mirror runtime-bridge.js: DSH profiles are addressed
                        // by `dsh:<profile.id>`, never by the canonical CLI key.
                        worker_ctx
                            .runtimes
                            .settle(
                                "dsh",
                                "dsh-boot-1",
                                &cmd_id,
                                json!({"value": {"backends": [{
                                    "key": "dsh:kode-claude", "display_name": "Claude · dsh",
                                    "enabled": true, "model_flag": "--model"
                                }]}}),
                            )
                            .unwrap();
                    }
                    "create_session" => {
                        current_sid = format!("mobile-{cmd_id}");
                        // Mirror `runtime-bridge.js`: blank reservation starts with
                        // status="exited" but already carries the runtime's own
                        // session_uuid and native thread id.
                        let mapped = worker_ctx
                            .runtimes
                            .publish(
                                &worker_ctx,
                                serde_json::from_value::<Publication>(json!({
                                    "runtime": "dsh",
                                    "boot_id": "dsh-boot-1",
                                    "sessions": [{
                                        "session_id": current_sid,
                                        "dto": {
                                            "backend_key": cmd["payload"]["backend_key"],
                                            "title": cmd["payload"]["title"].as_str().unwrap_or("DSH Chat"),
                                            "status": "exited",
                                            "session_uuid": current_sid,
                                            "native_thread_id": format!("thread-{cmd_id}"),
                                            "cwd": cmd["payload"]["cwd"],
                                            "model": "claude-sonnet-4-5"
                                        },
                                        "events": []
                                    }]
                                }))
                                .unwrap(),
                            )
                            .unwrap();
                        let pub_id = mapped["sessions"][0]["id"].as_u64().unwrap();
                        worker_ctx
                            .runtimes
                            .settle(
                                "dsh",
                                "dsh-boot-1",
                                &cmd_id,
                                json!({"value": {"id": pub_id, "runtime_session_id": current_sid}}),
                            )
                            .unwrap();
                    }
                    "input" => {
                        let text = cmd["payload"]["text"].as_str().unwrap().to_owned();
                        inputs_clone.lock().unwrap().push(text.clone());
                        let turn_n = inputs_clone.lock().unwrap().len();
                        worker_ctx
                            .runtimes
                            .publish(
                                &worker_ctx,
                                serde_json::from_value::<Publication>(json!({
                                    "runtime": "dsh",
                                    "boot_id": "dsh-boot-1",
                                    "sessions": [{
                                        "session_id": current_sid,
                                        "dto": {
                                            "backend_key": "claude",
                                            "title": "DSH Chat",
                                            "status": "idle",
                                            "cwd": cmd["payload"]["cwd"],
                                            "native_thread_id": "550e8400-e29b-41d4-a716-446655440099",
                                            "session_uuid": "550e8400-e29b-41d4-a716-446655440099"
                                        },
                                        "events": [
                                            {
                                                "key": format!("u-{turn_n}"),
                                                "kind": "message",
                                                "payload": { "role": "user", "text": text }
                                            },
                                            {
                                                "key": format!("a-{turn_n}"),
                                                "kind": "message",
                                                "payload": { "role": "agent", "text": format!("Reply {turn_n}") }
                                            },
                                            {
                                                "key": format!("q-{turn_n}"),
                                                "kind": "ask_user_question",
                                                "payload": { "question_id": "q-auto-1", "text": "Proceed?" }
                                            }
                                        ]
                                    }]
                                }))
                                .unwrap(),
                            )
                            .unwrap();
                        worker_ctx
                            .runtimes
                            .settle("dsh", "dsh-boot-1", &cmd_id, json!({"value": {"accepted": true}}))
                            .unwrap();
                    }
                    "answer" => {
                        answers_clone.lock().unwrap().push(cmd["payload"].clone());
                        worker_ctx
                            .runtimes
                            .settle("dsh", "dsh-boot-1", &cmd_id, json!({"value": {"accepted": true}}))
                            .unwrap();
                    }
                    "delete" => {
                        worker_ctx
                            .runtimes
                            .settle("dsh", "dsh-boot-1", &cmd_id, json!({"value": {"accepted": true}}))
                            .unwrap();
                        break 'worker;
                    }
                    _ => {}
                }
            }
        }
    });

    let client = reqwest::Client::new();

    // 1. Create session in `view` mode (auto placement -> `dsh`, status normalized to "idle").
    let created: Value = {
        let _guard = ENV_LOCK.lock().await;
        let _env = ScopedEnv::set(&[("KODE_GUI_STATE_PATH", &state_file)]);
        assert_eq!(host_discovery::preferred_session_view(), "view");
        let (code, mobile_dto) = mobile_setup::execute_hosted(
            ctx.clone(),
            "create_session",
            json!({
                "backend_key": "claude",
                "cwd": workdir,
                "title": "Mobile in View Mode"
            }),
        )
        .await;
        assert_eq!(code, 200, "mobile create_session in view mode: {mobile_dto}");
        assert_eq!(mobile_dto["runtime"], "dsh");
        assert_eq!(mobile_dto["status"], "idle");
        mobile_dto
    };

    let dsh_public_id = created["id"].as_u64().unwrap();
    assert!(dsh_public_id >= (1u64 << 40));

    // 2. Turn 1 via numeric ID on the initially blank reserved DSH session.
    let resp = client
        .post(format!("{base_url}/api/v1/sessions/{dsh_public_id}/input"))
        .bearer_auth(token)
        .json(&json!({ "text": "Hello Turn 1\n" }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    assert_eq!(resp.json::<Value>().await.unwrap()["accepted"], true);

    // 3. Turn 2 via `session_uuid` string path parameter!
    let thread_uuid = "550e8400-e29b-41d4-a716-446655440099";
    let resp = client
        .post(format!("{base_url}/api/v1/sessions/{thread_uuid}/input"))
        .bearer_auth(token)
        .json(&json!({ "text": "Hello Turn 2" }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    assert_eq!(resp.json::<Value>().await.unwrap()["accepted"], true);

    assert_eq!(
        *received_inputs.lock().unwrap(),
        vec!["Hello Turn 1".to_string(), "Hello Turn 2".to_string()]
    );

    // 4. Answer pending interaction without specifying `question_id` (auto-resolved from history).
    let resp = client
        .post(format!("{base_url}/api/v1/sessions/{thread_uuid}/answer"))
        .bearer_auth(token)
        .json(&json!({ "choice_index": 1, "submit": true }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 204);
    assert_eq!(
        received_answers.lock().unwrap()[0]["question_id"],
        "q-auto-1"
    );

    // 5. Read transcript from runtime event history!
    let transcript: Value = client
        .get(format!("{base_url}/api/v1/sessions/{thread_uuid}/transcript"))
        .bearer_auth(token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let texts: Vec<&str> = transcript["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|m| m["text"].as_str())
        .collect();
    assert_eq!(
        texts,
        vec!["Hello Turn 1", "Reply 1", "Hello Turn 2", "Reply 2"]
    );

    // 6. Kill session by DSH `runtime_session_id`.
    let rsid = created["runtime_session_id"].as_str().unwrap();
    let resp = client
        .delete(format!("{base_url}/api/v1/sessions/{rsid}"))
        .bearer_auth(token)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 204);
    dsh_worker.await.unwrap();
    gui_worker.abort();
}

#[tokio::test]
async fn tui_to_dsh_migration_transparently_forwards_old_ids_and_debounces_switch_window() {
    let dir = tempfile::tempdir().unwrap();
    let token = "admin-token-for-migration-test-1234567890";
    let (ctx, _hub, base_url, _abort) = spawn_inproc_workbench(dir.path(), token).await;

    let shared_uuid = "880e8400-e29b-41d4-a716-446655440001";
    let my_pid = std::process::id() as u64;

    // Step 1: GUI publishes session A (native_runtime_id = 5, session_uuid = shared_uuid).
    let gui_pub = ctx
        .runtimes
        .publish(
            &ctx,
            serde_json::from_value::<Publication>(json!({
                "runtime": "gui",
                "boot_id": "gui-boot-m1",
                "sessions": [{
                    "session_id": format!("gui:{my_pid}:5"),
                    "dto": {
                        "native_runtime_id": 5,
                        "native_process_id": my_pid,
                        "backend_key": "claude",
                        "title": "Migrating Thread",
                        "status": "idle",
                        "cwd": dir.path(),
                        "session_uuid": shared_uuid
                    },
                    "events": [{
                        "key": "t1",
                        "kind": "message",
                        "payload": { "role": "agent", "text": "Turn 1 from TUI" }
                    }]
                }]
            }))
            .unwrap(),
        )
        .unwrap();
    let gui_public_id = gui_pub["sessions"][0]["id"].as_u64().unwrap();

    // Register DSH online.
    ctx.runtimes
        .publish(
            &ctx,
            serde_json::from_value::<Publication>(json!({
                "runtime": "dsh",
                "boot_id": "dsh-boot-m1",
                "sessions": []
            }))
            .unwrap(),
        )
        .unwrap();

    // Step 2: GUI exits PTY 5 to hand off to DSH (`moveBatchToView`), while DSH
    // takes 300ms to finish `import_session` and publish successor B!
    ctx.runtimes
        .publish(
            &ctx,
            serde_json::from_value::<Publication>(json!({
                "runtime": "gui",
                "boot_id": "gui-boot-m1",
                "sessions": [{
                    "session_id": format!("gui:{my_pid}:5"),
                    "dto": {
                        "native_runtime_id": 5,
                        "native_process_id": my_pid,
                        "backend_key": "claude",
                        "title": "Migrating Thread",
                        "status": "exited",
                        "cwd": dir.path(),
                        "session_uuid": shared_uuid
                    },
                    "events": []
                }]
            }))
            .unwrap(),
        )
        .unwrap();

    let dsh_received = Arc::new(StdMutex::new(Vec::<String>::new()));
    let dsh_received_clone = dsh_received.clone();
    let worker_ctx = ctx.clone();
    let dir_path = dir.path().to_path_buf();

    // Delayed DSH import + command worker.
    let dsh_task = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(300)).await;
        worker_ctx
            .runtimes
            .publish(
                &worker_ctx,
                serde_json::from_value::<Publication>(json!({
                    "runtime": "dsh",
                    "boot_id": "dsh-boot-m1",
                    "sessions": [{
                        "session_id": "session-imported-dsh-1",
                        "dto": {
                            "backend_key": "claude",
                            "title": "Migrating Thread",
                            "status": "idle",
                            "cwd": dir_path,
                            "native_thread_id": shared_uuid,
                            "session_uuid": shared_uuid
                        },
                        "events": [{
                            "key": "t1",
                            "kind": "message",
                            "payload": { "role": "agent", "text": "Turn 1 from TUI" }
                        }]
                    }]
                }))
                .unwrap(),
            )
            .unwrap();

        for _ in 0..3 {
            let claimed = worker_ctx
                .runtimes
                .claim_wait("dsh", "dsh-boot-m1", Duration::from_secs(2))
                .await
                .unwrap();
            for cmd in claimed["commands"].as_array().into_iter().flatten() {
                let cid = cmd["id"].as_str().unwrap();
                let text = cmd["payload"]["text"].as_str().unwrap().to_owned();
                dsh_received_clone.lock().unwrap().push(text);
                worker_ctx
                    .runtimes
                    .settle("dsh", "dsh-boot-m1", cid, json!({"value": {"accepted": true}}))
                    .unwrap();
            }
        }
    });

    let client = reqwest::Client::new();

    // Immediately send Turn 2 using OLD `gui_public_id` WHILE migration is still in flight!
    // Wait for the new runtime to accept input during the switch window.
    let resp = client
        .post(format!("{base_url}/api/v1/sessions/{gui_public_id}/input"))
        .bearer_auth(token)
        .json(&json!({ "text": "Turn 2 via old gui_public_id" }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    assert_eq!(resp.json::<Value>().await.unwrap()["accepted"], true);

    // Turn 3 using GUI's raw internal PTY ID `5` (`native_runtime_id == 5`)!
    let resp = client
        .post(format!("{base_url}/api/v1/sessions/5/input"))
        .bearer_auth(token)
        .json(&json!({ "text": "Turn 3 via raw PTY id 5" }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    assert_eq!(resp.json::<Value>().await.unwrap()["accepted"], true);

    // Turn 4 from Mobile (`ctx.runtimes.command(gui_public_id, "input", ...)`).
    ctx.runtimes
        .command(
            gui_public_id,
            "input",
            json!({ "text": "Turn 4 from Mobile on old id" }),
            &uuid::Uuid::new_v4().to_string(),
        )
        .await
        .unwrap();

    dsh_task.await.unwrap();
    assert_eq!(
        *dsh_received.lock().unwrap(),
        vec![
            "Turn 2 via old gui_public_id".to_string(),
            "Turn 3 via raw PTY id 5".to_string(),
            "Turn 4 from Mobile on old id".to_string(),
        ]
    );

    // `GET /api/v1/sessions` returns ONLY the single live DSH session (no dead GUI ghost).
    let list: Value = client
        .get(format!("{base_url}/api/v1/sessions"))
        .bearer_auth(token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let sessions = list["sessions"].as_array().unwrap();
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0]["runtime"], "dsh");
    assert_eq!(sessions[0]["runtime_session_id"], "session-imported-dsh-1");
}
