#[cfg(not(windows))]
use std::path::PathBuf;

use super::*;

#[test]
fn hosted_input_payload_carries_the_optional_delivery_mode() {
    assert_eq!(
        crate::hosted_sessions::input_payload("hello", None),
        json!({"text": "hello"})
    );
    assert_eq!(
        crate::hosted_sessions::input_payload(
            "correct",
            Some(kode_relay_protocol::InputMode::Steer)
        ),
        json!({"text": "correct", "mode": "steer"})
    );
}

#[test]
fn fs_list_strips_windows_verbatim_prefixes() {
    assert_eq!(
        display_fs_path(std::path::Path::new(r"\\?\C:\Users\dev\project")),
        r"C:\Users\dev\project"
    );
    assert_eq!(
        display_fs_path(std::path::Path::new(r"\\?\UNC\server\share\project")),
        r"\\server\share\project"
    );
    assert_eq!(
        display_fs_path(std::path::Path::new("/Users/dev/project")),
        "/Users/dev/project"
    );
}

#[tokio::test]
async fn bridge_service_attaches_the_peer_address() {
    let router = axum::Router::new().route(
        "/peer",
        axum::routing::get(
            |axum::extract::ConnectInfo(peer): axum::extract::ConnectInfo<std::net::SocketAddr>| async move {
                peer.ip().to_string()
            },
        ),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, bridge_service(router)).await.unwrap() });

    let peer = reqwest::get(format!("http://{addr}/peer")).await.unwrap().text().await.unwrap();
    assert_eq!(peer, "127.0.0.1", "handlers see who is talking");
}

#[test]
fn native_transcripts_decode_codex_and_claude_envelopes_without_system_or_tool_noise() {
    let rows = [
        json!({"type":"response_item","payload":{"type":"message","role":"developer","content":[{"type":"input_text","text":"private system instructions"}]}}),
        json!({"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"检查工作区"}]}}),
        json!({"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"检查完成"}]}}),
        json!({"type":"response_item","payload":{"type":"function_call_output","output":"large tool output"}}),
        json!({"type":"user","message":{"role":"user","content":"继续"}}),
        json!({"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"read-1","content":"private file contents"}]}}),
        json!({"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"read-2","content":"another file"},{"type":"text","text":"Keep this human request"}]}}),
        json!({"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","name":"Read"},{"type":"text","text":"已完成"}]}}),
    ];
    let messages = parse_transcript_lines(rows.iter().map(Value::to_string));
    assert_eq!(messages.len(), 5);
    assert_eq!(
        messages
            .iter()
            .map(|row| row["text"].as_str().unwrap())
            .collect::<Vec<_>>(),
        vec!["检查工作区", "检查完成", "继续", "Keep this human request", "已完成"]
    );
}

#[test]
fn native_transcripts_hide_task_board_prompts_without_dropping_user_text() {
    let prompt = "[Kode task board rule for this turn]\nPrivate task\n[/Kode task board rule for this turn]";
    let rows = [
        json!({"type":"response_item","payload":{"type":"message","role":"user","content":[
            {"type":"input_text","text":"Continue that task"},{"type":"input_text","text":prompt}
        ]}}),
        json!({"type":"response_item","payload":{"type":"message","role":"user","content":[
            {"type":"input_text","text":prompt}
        ]}}),
        json!({"type":"user","message":{"role":"user","content":format!("Check the result\n{prompt}")}}),
        json!({"role":"user","message":{"content":format!("<user_query>Review the changes\n{prompt}</user_query>")}}),
        json!({"type":"message","role":"user","content":format!("Report the result\n{prompt}")}),
        json!({"type":"assistant","message":{"role":"assistant","content":prompt}}),
    ];
    let messages = parse_transcript_lines(rows.iter().map(Value::to_string));
    assert_eq!(
        messages.iter().map(|row| row["text"].as_str().unwrap()).collect::<Vec<_>>(),
        vec!["Continue that task", "Check the result", "Review the changes", "Report the result", prompt]
    );
    let backend = kode_core::session::jsonl_tail::Backend::Codex;
    let events = semantic::parse_line(17, backend, &rows[0].to_string());
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].payload["text"], "Continue that task");
    assert!(semantic::parse_line(17, backend, &rows[1].to_string()).is_empty());
}

#[test]
fn cursor_transcripts_decode_role_messages_and_unwrap_user_query() {
    let rows = [
        json!({"role":"user","message":{"content":[{"type":"text","text":"<timestamp>Wed</timestamp>\n<user_query>\n修复 Cursor 切 dsh\n</user_query>"}]}}),
        json!({"role":"assistant","message":{"content":[{"type":"tool_use","name":"Read","input":{"path":"/tmp/x"}}]}}),
        json!({"role":"assistant","message":{"content":[{"type":"text","text":"已完成修复"},{"type":"tool_use","name":"Grep","input":{}}]}}),
        json!({"cwd":"/tmp/project","title":"meta.json"}),
    ];
    let messages = parse_transcript_lines(rows.iter().map(Value::to_string));
    assert_eq!(
        messages,
        vec![
            json!({"role":"user","text":"修复 Cursor 切 dsh","kind":"text"}),
            json!({"role":"agent","text":"已完成修复","kind":"text"}),
        ]
    );
}

#[test]
fn git_status_preserves_literal_paths_and_rename_records() {
    let mut summary = WsGitSummary::default();
    parse_git_status(
        "## main...origin/main [ahead 2, behind 1]\0?? docs/SDK 升级指引（v1.3 → v1.4）.zh.md\0??  spaced \"name\"\\\t\n -> file \0R  new -> name.md\0old name.md\0C  copy.md\0source.md\0 M modified.md\0UU conflict.md\0",
        &mut summary,
        "sub/",
    );
    assert_eq!(summary.ahead, 2);
    assert_eq!(summary.behind, 1);
    assert_eq!(summary.untracked, 2);
    assert_eq!(summary.staged, 2);
    assert_eq!(summary.modified, 1);
    assert_eq!(summary.conflicts, 1);
    let paths: Vec<_> = summary
        .changes
        .iter()
        .map(|change| change.path.as_str())
        .collect();
    assert_eq!(
        paths,
        vec![
            "sub/docs/SDK 升级指引（v1.3 → v1.4）.zh.md",
            "sub/ spaced \"name\"\\\t\n -> file ",
            "sub/new -> name.md",
            "sub/copy.md",
            "sub/modified.md",
            "sub/conflict.md",
        ]
    );
}

#[cfg(not(windows))]
#[tokio::test]
async fn git_untracked_preview_handles_special_paths_and_missing_files() {
    let repo = tempfile::tempdir().unwrap();
    let root = repo.path().canonicalize().unwrap();
    run_git_raw(&root, &["init"]).unwrap();
    let names = [
        "SDK 升级指引（v1.3 → v1.4）.zh.md",
        " spaced \"name\"\\\t\n -> file ",
    ];
    for name in names {
        std::fs::write(root.join(name), "preview content\n").unwrap();
    }
    let summary = read_git_summary_best_effort(&root, 1);
    assert_eq!(summary.untracked, 2);
    for name in names {
        let change = summary
            .changes
            .iter()
            .find(|change| change.path == name)
            .unwrap();
        let preview = git_diff(Query(GitDiffQuery {
            cwd: root.to_str().unwrap().into(),
            path: change.path.clone(),
            bucket: change.bucket.clone(),
        }))
        .await
        .unwrap()
        .0;
        assert_eq!(preview.path, name);
        assert!(preview.content.contains("+preview content"));
    }
    assert!(run_diff_no_index(&root.join("missing.md")).is_err());
    std::fs::write(root.join("empty.md"), "").unwrap();
    assert!(run_diff_no_index(&root.join("empty.md")).is_ok());
}

#[test]
fn bridge_history_coalesces_meta_without_evicting_messages() {
    let bus = BridgeBus::new();
    let mut live = bus.subscribe();
    bus.emit(EventEnvelope::new(
        7,
        "message",
        json!({"id":"m1","role":"assistant","text":"kept"}),
    ));
    bus.emit(EventEnvelope::new(
        7,
        "meta",
        json!({"model":"gpt-5.6-sol","tokens":1,"title":"analysis"}),
    ));
    // Coalescing is history-only. Live consumers still receive the original
    // message/meta events rather than a synthesized snapshot.
    assert_eq!(live.try_recv().unwrap().r#type, "message");
    assert_eq!(live.try_recv().unwrap().payload["tokens"], 1);

    for tokens in 2..=1200 {
        bus.emit(EventEnvelope::new(
            7,
            "meta",
            json!({"model":null,"tokens":tokens,"title":null}),
        ));
    }

    let history = bus.history_for(7, 0, 1000, None);
    assert_eq!(history.len(), 2);
    assert_eq!(history[0].r#type, "message");
    assert_eq!(history[0].payload["text"], "kept");
    assert_eq!(history[1].r#type, "meta");
    assert_eq!(history[1].payload["model"], "gpt-5.6-sol");
    assert_eq!(history[1].payload["title"], "analysis");
    assert_eq!(history[1].payload["tokens"], 1200);
}

fn config_with_fake_codebuddy() -> Config {
    let mut config = Config::default();
    let backend = config
        .backends
        .get_mut("codebuddy")
        .expect("default config should include codebuddy");
    backend.command = "/bin/sh".to_string();
    backend.args = vec!["-c".to_string(), "sleep 5".to_string()];
    backend.model_flag = None;
    backend.permission_mode_flag = None;
    backend.default_model = None;
    config
}

#[tokio::test]
async fn tcodex_rollout_events_drive_busy_and_idle_status() {
    use kode_core::session::{jsonl_tail::Backend, state::Status, Session};
    use std::io::Write;
    let root = std::env::temp_dir().join(format!("kode-tcodex-status-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    let path = root.join("rollout.jsonl");
    let mut file = std::fs::File::create(&path).unwrap();
    // Historical completed turns must not put a restored tab back into busy.
    writeln!(
        file,
        r#"{{"type":"event_msg","payload":{{"type":"task_started","turn_id":"old"}}}}"#
    )
    .unwrap();
    writeln!(
        file,
        r#"{{"type":"event_msg","payload":{{"type":"task_complete","turn_id":"old"}}}}"#
    )
    .unwrap();
    file.flush().unwrap();
    let ctx = build_test_ctx(Config::default(), "test-tcodex-status".into());
    let mut status_events = ctx.bus.subscribe();
    let session = Session::structured(
        71,
        "tcodex",
        "fixture",
        std::path::Path::new("/tmp/example-workspace"),
        "thread".into(),
        "gpt-test".into(),
    );
    ctx.sessions.lock().insert(71, session);
    semantic::spawn_path(71, Backend::Tcodex, path, Arc::clone(&ctx.bus));
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let event = status_events.recv().await.unwrap();
            if event.session_id == 71
                && event.r#type == "session.status"
                && event.payload["status"] == "idle"
            {
                break;
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(ctx.sessions.lock()[&71].state.status, Status::Idle);
    writeln!(
        file,
        r#"{{"type":"event_msg","payload":{{"type":"task_started","turn_id":"live"}}}}"#
    )
    .unwrap();
    file.flush().unwrap();
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let event = status_events.recv().await.unwrap();
            if event.session_id == 71
                && event.r#type == "session.status"
                && event.payload["status"] == "busy"
            {
                break;
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(ctx.sessions.lock()[&71].state.status, Status::Busy);
    // Stale completions must not clear a newer live turn.
    ctx.bus.emit(EventEnvelope::new(
        71,
        "session.turn_finished",
        json!({"turn_id":"old"}),
    ));
    writeln!(
        file,
        r#"{{"type":"event_msg","payload":{{"type":"task_complete","turn_id":"live"}}}}"#
    )
    .unwrap();
    file.flush().unwrap();
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let event = status_events.recv().await.unwrap();
            if event.session_id == 71
                && event.r#type == "session.status"
                && event.payload["status"] == "idle"
            {
                break;
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(ctx.sessions.lock()[&71].state.status, Status::Idle);
    ctx.bus.emit(EventEnvelope::new(
        71,
        "session.exited",
        json!({"exit_code":0}),
    ));
    ctx.sessions.lock().remove(&71);
    drop(file);
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn answer_input_selects_and_confirms_the_choice() {
    assert_eq!(answer_input(0), b"\r");
    assert_eq!(answer_input(3), b"\x1b[B\x1b[B\x1b[B\r");
}

#[test]
fn mobile_text_input_strips_only_trailing_line_endings() {
    assert_eq!(text_input_body("hello\n"), "hello");
    assert_eq!(text_input_body("hello\r\n"), "hello");
    assert_eq!(text_input_body("first\nsecond\n"), "first\nsecond");
    assert_eq!(text_input_body("\n"), "");
    assert_eq!(text_input_body("plain text"), "plain text");
}

#[cfg(not(windows))]
#[test]
fn non_windows_mobile_text_input_waits_for_render() {
    assert_eq!(TEXT_INPUT_SUBMIT_DELAY, Duration::from_millis(300));
}

#[cfg(windows)]
#[test]
fn windows_mobile_text_input_waits_for_conpty_render() {
    assert_eq!(TEXT_INPUT_SUBMIT_DELAY, Duration::from_millis(500));
}

#[cfg(not(windows))]
#[tokio::test]
async fn mobile_text_input_submits_with_a_separate_carriage_return() {
    use std::collections::HashMap;

    let root = std::env::temp_dir().join(format!(
        "kode-bridge-mobile-input-{}",
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&root).unwrap();
    let captured = root.join("input.bin");

    let mut backends = HashMap::new();
    backends.insert(
        "capture".to_string(),
        BackendConfig {
            protocol: None,
            command: "/bin/sh".to_string(),
            args: vec![
                "-c".to_string(),
                format!(
                    "stty raw -echo; dd bs=1 count=6 of='{}' 2>/dev/null",
                    captured.display()
                ),
            ],
            default_model: None,
            model_flag: None,
            permission_mode_flag: None,
            mcp_setup: None,
            acp: None,
            enabled: None,
        },
    );
    let ctx = build_test_ctx(
        Config {
            default_backend: "capture".to_string(),
            backends,
            ui: kode_core::config::UiConfig::default(),
            account: Default::default(),
        },
        "test-mobile-input".to_string(),
    );
    let session = create_session(
        axum::Extension(Arc::clone(&ctx)),
        axum::Json(CreateSessionReq {
            agent_authority_node_id: None,
            naming_prompt: None,
            transport: Some("pty".to_string()),
            backend_key: "capture".to_string(),
            cwd: Some(
                std::env::current_dir()
                    .unwrap()
                    .to_string_lossy()
                    .into_owned(),
            ),
            cols: Some(80),
            rows: Some(24),
            permission_mode: None,
            model: None,
            reasoning_effort: None,
            resume_session_uuid: None,
            memory_context: None,
            extra_args: None,
            prompt: None,
            headless: false,
            runtime: None,
            title: None,
            term_theme: None,
            system_prompt: None,
        }),
    )
    .await
    .expect("capture session should start");

    // Give the child enough time to switch the slave PTY into raw mode.
    tokio::time::sleep(Duration::from_millis(100)).await;
    let status = post_input(
        axum::Extension(Arc::clone(&ctx)),
        axum::extract::Path(session.id),
        axum::Json(InputReq {
            attachments: vec![],
            text: Some("hello\n".to_string()),
            bytes_b64: None,
            mode: None,
        }),
    )
    .await
    .expect("mobile text input should be accepted");
    assert_eq!(status, StatusCode::NO_CONTENT);

    let mut bytes = Vec::new();
    for _ in 0..50 {
        if let Ok(found) = std::fs::read(&captured) {
            if found.len() >= 6 {
                bytes = found;
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(bytes, b"hello\r");

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn create_session_sanitizes_requested_model() {
    assert_eq!(
        sanitize_requested_model(Some("Claude-Opus-4.8-1M Note: The model was saved")).as_deref(),
        Some("Claude-Opus-4.8-1M")
    );
    assert_eq!(sanitize_requested_model(Some("auto")), None);
    assert_eq!(sanitize_requested_model(Some(" \n ")), None);
    assert_eq!(sanitize_requested_model(None), None);
}

#[tokio::test]
async fn git_commit_views_include_clean_merge_changes() {
    let repo = tempfile::tempdir().unwrap();
    let root = repo.path();
    let git = |args: &[&str]| {
        let output = std::process::Command::new("git")
            .args([
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@example.invalid",
                "-c",
                "commit.gpgsign=false",
                "-c",
                "core.hooksPath=/dev/null",
            ])
            .args(args)
            .current_dir(root)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout).unwrap().trim().to_string()
    };
    git(&["init", "-b", "fixture-main"]);
    std::fs::write(root.join("base.txt"), "base\n").unwrap();
    git(&["add", "."]);
    git(&["commit", "-m", "root"]);
    let initial = git(&["rev-parse", "HEAD"]);
    git(&["checkout", "-b", "fixture-topic"]);
    std::fs::write(root.join("topic.txt"), "topic change\n").unwrap();
    git(&["add", "."]);
    git(&["commit", "-m", "topic"]);
    let ordinary = git(&["rev-parse", "HEAD"]);
    git(&["checkout", "fixture-main"]);
    std::fs::write(root.join("main.txt"), "main change\n").unwrap();
    git(&["add", "."]);
    git(&["commit", "-m", "main"]);
    git(&["merge", "--no-ff", "fixture-topic", "-m", "merge topic"]);
    let merged = git(&["rev-parse", "HEAD"]);
    // A clean merge has no combined diff, but does change the first parent's tree.
    assert!(git(&[
        "show",
        "--format=",
        "--name-status",
        "--diff-merges=combined",
        &merged
    ])
    .is_empty());
    git(&["config", "diff.merges", "combined"]);
    let cwd = root.to_str().unwrap();
    for (commit, file, added) in [
        (initial.as_str(), "base.txt", "+base"),
        (ordinary.as_str(), "topic.txt", "+topic change"),
        (merged.as_str(), "topic.txt", "+topic change"),
    ] {
        let detail = git_commit_detail(Query(GitCommitDiffQuery {
            cwd: cwd.into(),
            commit: commit.into(),
        }))
        .await
        .unwrap()
        .0;
        let full = git_commit_diff(Query(GitCommitDiffQuery {
            cwd: cwd.into(),
            commit: commit.into(),
        }))
        .await
        .unwrap()
        .0;
        let single = git_commit_file_diff(Query(GitCommitFileDiffQuery {
            cwd: cwd.into(),
            commit: commit.into(),
            path: file.into(),
        }))
        .await
        .unwrap()
        .0;

        assert_eq!(detail.files.len(), 1, "commit {commit}");
        assert_eq!(detail.files[0].path, file);
        assert_eq!(detail.files[0].status, "A");
        assert!(full.content.contains(added), "{}", full.content);
        assert!(single.content.contains(added), "{}", single.content);
        assert!(!full.content.contains("diff --cc"));
        assert!(!single.content.contains("diff --cc"));
    }
}

#[test]
fn git_history_helpers_parse_summary_additions() {
    let branches = parse_git_branches(
        "refs/heads/main\x1fmain\x1f*\nrefs/remotes/origin/HEAD\x1forigin/HEAD\x1f \nrefs/remotes/origin/dev\x1forigin/dev\x1f ",
    );
    assert_eq!(branches.len(), 2);
    assert!(branches[0].current);
    assert!(!branches[0].remote);
    assert_eq!(branches[1].name, "origin/dev");
    assert!(branches[1].remote);

    let commits = parse_git_commits(
        "0123456789abcdef\x1f0123456\x1fAlice\x1f1720000000\x1fadd git history\x1fabcdef0 1111111\x1fHEAD -> main, origin/main, tag: v1\n",
    );
    assert_eq!(commits.len(), 1);
    assert_eq!(commits[0].short_hash, "0123456");
    assert_eq!(commits[0].subject, "add git history");
    assert_eq!(commits[0].parents, vec!["abcdef0", "1111111"]);
    assert_eq!(
        commits[0].decorations,
        vec!["HEAD", "main", "origin/main", "tag: v1"]
    );

    let labels = parse_commit_decorations(
        "HEAD -> refs/heads/main, refs/remotes/origin/main, tag: refs/tags/v1",
    );
    assert_eq!(labels, vec!["HEAD", "main", "origin/main", "tag: v1"]);

    let detail = parse_commit_detail(
        "0123456",
        "full message\n\nbody\x1e\nM\tapps/gui/src/lib/WorkspacePanel.svelte\nA\tnew-file.txt\n",
    );
    assert_eq!(detail.message, "full message\n\nbody");
    assert_eq!(detail.files.len(), 2);
    assert_eq!(detail.files[0].status, "M");

    assert!(is_valid_commit_hash("0123456"));
    assert!(!is_valid_commit_hash("main"));
}

/// 新增的 `/api/v1/memory/recent` 路由(GUI Browse 面板远端历史入口)契约:
/// 已 approve 的 fact 应能通过 memory_recent handler 拉出,形态与 /search 一致
/// (hits 数组,带 id/body/snippet/scope 等)。
#[tokio::test]
async fn memory_recent_returns_approved_facts() {
    use kode_memory::{store::Verdict, Scope};

    let root = std::env::temp_dir().join(format!(
        "kode-bridge-mem-recent-{}",
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&root).unwrap();

    // 直接构造一个带 memory vault 的 Ctx(build_test_ctx 的 memory 是 None)
    let store = kode_memory::MemoryStore::open(&root).expect("open store");
    let budget = kode_memory::BudgetStore::open(&root).expect("open budget");
    let mem = Arc::new(MemoryHandle {
        root: root.clone(),
        store: tokio::sync::Mutex::new(store),
        budget: tokio::sync::Mutex::new(budget),
    });

    // propose 一条 → review 通过 → 进 facts 表
    {
        let mut store = mem.store.lock().await;
        let res = store
            .propose(
                "tester",
                None,
                Scope::parse("shared").unwrap(),
                "recent route smoke fact",
                vec!["smoke".into()],
                None,
                Some(0.9),
                None,
                true,
                None,
                None,
            )
            .expect("propose");
        let id = match res {
            kode_memory::store::ProposeResult::Accepted { id } => id,
            other => panic!("unexpected propose result: {other:?}"),
        };
        store.review(&id, Verdict::Approve).expect("approve");
    }

    let base = build_test_ctx(Config::default(), "t".into());
    let ctx = Arc::new(Ctx {
        runtimes: Default::default(),
        cloud_sync: Default::default(),
        agent_backends: Default::default(),
        acp: Arc::new(acp::Registry::default()),
        config: base.config.clone(),
        sessions: Arc::clone(&base.sessions),
        core_tx: base.core_tx.clone(),
        next_id: Arc::clone(&base.next_id),
        bus: Arc::clone(&base.bus),
        token: Arc::clone(&base.token),
        shells: Arc::clone(&base.shells),
        memory: Some(mem),
        node_hub: Default::default(),
        peer_relay: Default::default(),
        ssh_pool: base.ssh_pool.clone(),
        hosts: base.hosts.clone(),
        listen_addr: Arc::clone(&base.listen_addr),
        hook_relay_socket: None,
    });

    let Json(body) = memory_recent(
        axum::Extension(Arc::clone(&ctx)),
        axum::extract::Query(MemoryRecentQuery {
            scope: None,
            since_hours: None,
            limit: None,
        }),
    )
    .await
    .expect("memory_recent should succeed");

    let hits = body.get("hits").and_then(|v| v.as_array()).expect("hits");
    assert!(
        hits.iter().any(|h| h
            .get("snippet")
            .and_then(|s| s.as_str())
            .map(|s| s.contains("recent route smoke fact"))
            .unwrap_or(false)),
        "recent should include the approved fact, got: {body}"
    );

    let _ = std::fs::remove_dir_all(root);
}

#[cfg(not(windows))]
#[test]
fn resume_meta_snapshot_reads_codebuddy_history_for_cwd() {
    let root = std::env::temp_dir().join(format!(
        "kode-bridge-resume-meta-{}",
        uuid::Uuid::new_v4().simple()
    ));
    let old_home = std::env::var_os("HOME");
    std::fs::create_dir_all(&root).unwrap();
    std::env::set_var("HOME", &root);

    let cwd = PathBuf::from("/srv/work/demo");
    let sid = "11111111-2222-3333-4444-555555555555";
    let dir = root
        .join(".codebuddy")
        .join("projects")
        .join("srv-work-demo");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(
        dir.join(format!("{sid}.jsonl")),
        concat!(
            r#"{"type":"ai-title","aiTitle":"Remote resume"}"#,
            "\n",
            r#"{"type":"message","role":"assistant","providerData":{"requestModelName":"claude-opus-4.7","usage":{"totalTokens":42}}}"#,
            "\n",
            r#"{"type":"message","role":"assistant","providerData":{"requestModelName":"claude-opus-4.7","usage":{"totalTokens":58}}}"#,
            "\n",
        ),
    )
    .unwrap();

    let meta = resume_meta_snapshot("codebuddy", &cwd, Some(sid)).unwrap();
    assert_eq!(meta.title.as_deref(), Some("Remote resume"));
    assert_eq!(meta.model.as_deref(), Some("claude-opus-4.7"));
    assert_eq!(meta.total_tokens, Some(58));

    match old_home {
        Some(v) => std::env::set_var("HOME", v),
        None => std::env::remove_var("HOME"),
    }
    let _ = std::fs::remove_dir_all(root);
}

/// SpecOps 通过 bridge HTTP API 创建 session 后，
/// bus 上必须 emit `session.created` 事件，让 GUI 前端能创建对应 tab。
#[cfg(not(windows))]
#[tokio::test]
async fn create_session_emits_session_created_on_bus() {
    let config = config_with_fake_codebuddy();
    let token = "test-token-create-session".to_string();
    let ctx = build_test_ctx(config, token);
    let mut rx = ctx.bus.subscribe();

    // 模拟 SpecOps 通过 HTTP API 调用 create_session
    let req = CreateSessionReq {
        agent_authority_node_id: None,
        naming_prompt: None,
        transport: Some("pty".to_string()),
        backend_key: "codebuddy".to_string(),
        cwd: Some(
            std::env::current_dir()
                .unwrap()
                .to_string_lossy()
                .into_owned(),
        ),
        cols: Some(80),
        rows: Some(24),
        permission_mode: Some("bypass".to_string()),
        model: None,
        reasoning_effort: None,
        resume_session_uuid: None,
        memory_context: None,
        extra_args: None,
        prompt: Some("test specops prompt".to_string()),
        headless: false,
        runtime: None,
            title: None,
            term_theme: None,
        system_prompt: None,
    };

    let response = create_session(axum::Extension(Arc::clone(&ctx)), axum::Json(req))
        .await
        .expect("create_session should succeed");

    let session_id = response.id;

    // 应该能从 bus 拿到 session.created 事件
    let env = rx
        .try_recv()
        .expect("session.created should be emitted on bus");
    assert_eq!(env.r#type, "session.created");
    assert_eq!(env.session_id, session_id);

    let payload = env.payload;
    assert_eq!(payload["id"], session_id);
    assert_eq!(payload["backend_key"], "codebuddy");
    assert_eq!(payload["status"], "starting");
    assert!(payload["cwd"].is_string());
}

/// SpecOps Open session 通过 bridge focus endpoint 请求 GUI 聚焦对应 tab。
#[cfg(not(windows))]
#[tokio::test]
async fn focus_session_emits_focus_requested_on_bus() {
    let config = config_with_fake_codebuddy();
    let token = "test-token-focus-session".to_string();
    let ctx = build_test_ctx(config, token);
    let req = CreateSessionReq {
        agent_authority_node_id: None,
        naming_prompt: None,
        transport: Some("pty".to_string()),
        backend_key: "codebuddy".to_string(),
        cwd: Some(
            std::env::current_dir()
                .unwrap()
                .to_string_lossy()
                .into_owned(),
        ),
        cols: Some(80),
        rows: Some(24),
        permission_mode: Some("bypass".to_string()),
        model: None,
        reasoning_effort: None,
        resume_session_uuid: None,
        memory_context: None,
        extra_args: None,
        prompt: Some("test focus prompt".to_string()),
        headless: false,
        runtime: None,
            title: None,
            term_theme: None,
        system_prompt: None,
    };
    let response = create_session(axum::Extension(Arc::clone(&ctx)), axum::Json(req))
        .await
        .expect("create_session should succeed");
    let session_id = response.id;
    let _ = ctx.bus.subscribe().try_recv();
    let mut rx = ctx.bus.subscribe();

    let status = post_focus(
        axum::Extension(Arc::clone(&ctx)),
        axum::extract::Path(session_id),
    )
    .await
    .expect("focus should succeed");
    assert_eq!(status, StatusCode::NO_CONTENT);

    let env = rx.try_recv().expect("focus event should be emitted on bus");
    assert_eq!(env.r#type, "session.focus_requested");
    assert_eq!(env.session_id, session_id);
    // payload 携带 session DTO,供 GUI 在 tab 缺失时补建。
    assert_eq!(env.payload["id"], session_id);
    assert_eq!(env.payload["backend_key"], "codebuddy");
}

#[test]
fn transcript_filter_keeps_prose_drops_only_control() {
    // Empty is always dropped.
    assert!(is_control_line("agent", ""));
    // Injected tags dropped for either role.
    assert!(is_control_line("agent", "<system-reminder>foo"));
    assert!(is_control_line("user", "<command-name>/clear"));
    assert!(is_control_line("user", "<local-command-stdout>"));
    assert!(is_control_line("user", "<user-prompt-submit-hook>"));
    // Ordinary prose starting with '<' is KEPT (this was the bug).
    assert!(!is_control_line("agent", "<div> is an HTML tag"));
    assert!(!is_control_line("agent", "> quoted reply"));
    // Slash / C-b are control only for the user.
    assert!(is_control_line("user", "/model"));
    assert!(is_control_line("user", "C-b c"));
    // An assistant reply that starts with a path or C-b is real content.
    assert!(!is_control_line(
        "agent",
        "/Users/foo/bar.rs:12 is the spot"
    ));
    assert!(!is_control_line("agent", "C-b is the tmux prefix key"));
}

/// Transcript parsing must surface tool invocations (function_call /
/// function_call_result) as `tool_use` / `tool_result` entries, while skipping
/// protocol-level tools (AskUserQuestion etc.) that have their own cards.
#[test]
fn transcript_includes_tool_use() {
    // A miniature but representative codebuddy jsonl: one assistant message,
    // one Grep tool call + its result, and one AskUserQuestion call that must
    // NOT appear in the transcript (it surfaces as its own card).
    let lines = [
        r#"{"type":"message","role":"assistant","content":[{"type":"output_text","text":"I'll search the repo."}]}"#,
        r#"{"type":"function_call","callId":"call_abc","name":"Grep","arguments":"{\"pattern\":\"foo\"}","providerData":{"argumentsDisplayText":"pattern=foo"}}"#,
        r#"{"type":"function_call_result","name":"Grep","callId":"call_abc","status":"completed","output":{"type":"text","text":"src/lib.rs:10: let foo = 1;"}}"#,
        r#"{"type":"function_call","callId":"call_def","name":"AskUserQuestion","arguments":"{\"questions\":[{\"question\":\"which?\"}]}"#,
        r#"}"#,
        // Unrelated line types should be skipped silently.
        r#"{"type":"ai-title","aiTitle":"demo"}"#,
    ];
    let messages = parse_transcript_lines(lines);
    // message → kind=text
    let text_msg = messages
        .iter()
        .find(|m| m.get("kind").and_then(|v| v.as_str()) == Some("text"))
        .expect("text entry should exist");
    assert_eq!(text_msg["role"], "agent");
    assert_eq!(text_msg["text"], "I'll search the repo.");
    // Grep function_call → kind=tool_use, tool=Grep
    let tool_use = messages
        .iter()
        .find(|m| m.get("kind").and_then(|v| v.as_str()) == Some("tool_use"))
        .expect("tool_use entry should exist");
    assert_eq!(tool_use["tool"], "Grep");
    assert_eq!(tool_use["tool_call_id"], "call_abc");
    assert_eq!(tool_use["summary"], "pattern=foo");
    assert_eq!(tool_use["status"], "running");
    // Grep function_call_result → kind=tool_result, preview non-empty
    let tool_result = messages
        .iter()
        .find(|m| m.get("kind").and_then(|v| v.as_str()) == Some("tool_result"))
        .expect("tool_result entry should exist");
    assert_eq!(tool_result["tool"], "Grep");
    assert_eq!(tool_result["tool_call_id"], "call_abc");
    assert!(tool_result["preview"]
        .as_str()
        .unwrap_or("")
        .contains("src/lib.rs"));
    assert_eq!(tool_result["status"], "ok");
    // AskUserQuestion (protocol-level) must NOT appear anywhere in messages.
    assert!(
        messages
            .iter()
            .all(|m| m.get("tool").and_then(|v| v.as_str()) != Some("AskUserQuestion")),
        "AskUserQuestion should be filtered out, got: {messages:?}"
    );
}

#[cfg(test)]
mod build_session_env_tests {
    use crate::{build_session_env, build_test_ctx};
    use kode_core::config::Config;

    #[tokio::test]
    async fn includes_all_three_when_socket_set() {
        let config = Config::default();
        let ctx = build_test_ctx(config, "tok".into());
        // 模拟 hook_relay_socket 已设
        let mut ctx = (*ctx).clone();
        ctx.hook_relay_socket = Some(std::path::PathBuf::from("/tmp/test-hook.sock"));
        let env = build_session_env(&ctx, 42, "codex", None);
        let keys: Vec<&str> = env.iter().map(|(k, _)| k.as_str()).collect();
        assert!(keys.contains(&"KODE_HOST"), "missing KODE_HOST");
        assert!(keys.contains(&"KODE_HOOK_SOCK"), "missing KODE_HOOK_SOCK");
        assert!(keys.contains(&"KODE_SESSION_ID"), "missing KODE_SESSION_ID");
        assert!(
            keys.contains(&"KODE_BACKEND_KEY"),
            "missing KODE_BACKEND_KEY"
        );
        assert!(
            keys.contains(&"KODE_MEMORY_ROOT"),
            "missing KODE_MEMORY_ROOT"
        );
        assert_eq!(
            env.iter()
                .find(|(k, _)| k == "TERM_THEME")
                .map(|(_, v)| v.as_str()),
            Some("dark")
        );
        assert_eq!(
            env.iter()
                .find(|(k, _)| k == "COLORFGBG")
                .map(|(_, v)| v.as_str()),
            Some("15;0")
        );
        let sock = env.iter().find(|(k, _)| k == "KODE_HOOK_SOCK").unwrap();
        assert_eq!(sock.1, "/tmp/test-hook.sock");
        let sid = env.iter().find(|(k, _)| k == "KODE_SESSION_ID").unwrap();
        assert_eq!(sid.1, "42");
    }

    #[tokio::test]
    async fn omits_sock_when_none() {
        let config = Config::default();
        let ctx = build_test_ctx(config, "tok".into());
        // hook_relay_socket = None(build_test_ctx 默认)
        let env = build_session_env(&ctx, 7, "codebuddy", Some("light"));
        let keys: Vec<&str> = env.iter().map(|(k, _)| k.as_str()).collect();
        assert!(keys.contains(&"KODE_HOST"));
        assert!(
            !keys.contains(&"KODE_HOOK_SOCK"),
            "should not have KODE_HOOK_SOCK"
        );
        assert!(keys.contains(&"KODE_SESSION_ID"));
        assert!(keys.contains(&"KODE_MEMORY_ROOT"));
        let sid = env.iter().find(|(k, _)| k == "KODE_SESSION_ID").unwrap();
        assert_eq!(sid.1, "7");
        assert_eq!(
            env.iter()
                .find(|(k, _)| k == "TERM_THEME")
                .map(|(_, v)| v.as_str()),
            Some("light")
        );
        assert_eq!(
            env.iter()
                .find(|(k, _)| k == "COLORFGBG")
                .map(|(_, v)| v.as_str()),
            Some("0;15")
        );
    }
}

/// Remote clients see each PTY agent's native permission modes: Codex
/// presets, and Claude's cycle including bypass via the bypass-option flag.
#[cfg(not(windows))]
#[tokio::test]
async fn pty_permission_snapshot_lists_native_modes() {
    let mut config = Config::default();
    for key in ["codex", "claude"] {
        let backend = config.backends.get_mut(key).unwrap();
        backend.command = "/bin/sh".into();
        backend.args = vec!["-c".into(), "sleep 30".into(), "--no-daemon".into()];
        backend.default_model = None;
    }
    let ctx = build_test_ctx(config, "test-token-permission".into());
    for (key, mode, labels, current) in [
        ("codex", None, vec!["Ask for approval", "Full Access"], "default"),
        ("codex", Some("bypass"), vec!["Ask for approval", "Full Access"], "bypassPermissions"),
        ("claude", None, vec!["Default", "Auto", "Accept edits", "Plan", "Bypass permissions"], "default"),
    ] {
        let req = CreateSessionReq {
            agent_authority_node_id: None,
            naming_prompt: None,
            transport: Some("pty".into()),
            backend_key: key.into(),
            cwd: Some(std::env::temp_dir().to_string_lossy().into_owned()),
            cols: Some(80),
            rows: Some(24),
            permission_mode: mode.map(str::to_string),
            model: None,
            reasoning_effort: None,
            resume_session_uuid: None,
            memory_context: None,
            extra_args: None,
            prompt: None,
            headless: false,
            runtime: None,
            title: None,
            term_theme: None,
            system_prompt: None,
        };
        let id = create_session(axum::Extension(Arc::clone(&ctx)), axum::Json(req))
            .await
            .unwrap()
            .id;
        let g = ctx.sessions.lock();
        let snapshot = permission_snapshot(&ctx, &g[&id]);
        assert_eq!(snapshot["permission_mode"], current, "{key}");
        let names: Vec<_> = snapshot["permission_modes"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| m["label"].as_str().unwrap().to_string())
            .collect();
        assert_eq!(names, labels, "{key}");
        g[&id].pty.as_ref().unwrap().kill();
    }
}

/// 恢复矩阵(代表性 backend × 真 PTY)：给 4 个有代表性的 backend 用
/// `resume_session_uuid` 起真 PTY(command 覆写成 `/bin/sh`,不启真实 CLI),
/// 断言各自 resume argv 形式与 kode-core 的 `ResumeStyle` 一致。
/// 与纯逻辑矩阵互补：这里验证「配置 → 真 spawn」链路不断。
#[cfg(not(windows))]
#[tokio::test]
async fn restore_matrix_spawns_representative_backends_with_correct_resume_args() {
    // Kode GUI 起的 agent shell 会继承 KODE_GUI_RUNTIME=1,使 create_session
    // 去连真实 workbench 的 reserve_gui_session(runtime 租约 15s),测试会卡
    // 20s 后以 "Another Host already owns this runtime" 失败。这是环境泄漏,
    // 与本用例无关,临时摘掉并在 Drop 时恢复。
    struct GuiRuntimeEnvGuard(Option<std::ffi::OsString>);
    impl GuiRuntimeEnvGuard {
        fn unset() -> Self {
            let previous = std::env::var_os("KODE_GUI_RUNTIME");
            std::env::remove_var("KODE_GUI_RUNTIME");
            Self(previous)
        }
    }
    impl Drop for GuiRuntimeEnvGuard {
        fn drop(&mut self) {
            if let Some(value) = self.0.take() {
                std::env::set_var("KODE_GUI_RUNTIME", value);
            }
        }
    }
    let _env_guard = GuiRuntimeEnvGuard::unset();

    let mut config = Config::default();
    for key in ["codebuddy", "claude", "codex", "opencode", "antigravity"] {
        let backend = config.backends.get_mut(key).unwrap();
        // ResumeStyle::SessionFlag 的别名含 `-c`(--continue),不能用
        // `/bin/sh -c "sleep 30"` 做 fixture,否则 inject_resume_flag 会误判
        // 「用户已提供续接参数」而跳过注入。该组非 codex 系,不跑
        // codex_runtime 的 `<cmd> --help` 进程隔离检查;其余组沿用
        // `/bin/sh`(其 --help 返回 0,能过 codex 检查)。
        let session_flag = kode_core::session::backend::profile_for_key(key).is_some_and(|p| {
            p.resume_style() == kode_core::session::backend::ResumeStyle::SessionFlag
        });
        if session_flag {
            backend.command = "sleep".into();
            backend.args = vec!["30".into()];
        } else {
            backend.command = "/bin/sh".into();
            backend.args = vec!["-c".into(), "sleep 30".into(), "--no-daemon".into()];
        }
        backend.default_model = None;
    }
    let ctx = build_test_ctx(config, "test-token-restore-matrix".into());
    let sid = "11111111-1111-4111-8111-111111111111";
    for (key, resume_flag) in [
        ("codebuddy", "--resume"),
        ("claude", "--resume"),
        ("codex", "resume"),
        ("opencode", "--session"),
        ("antigravity", "--resume"),
    ] {
        let req = CreateSessionReq {
            agent_authority_node_id: None,
            naming_prompt: None,
            transport: Some("pty".into()),
            backend_key: key.into(),
            cwd: Some(std::env::temp_dir().to_string_lossy().into_owned()),
            cols: Some(80),
            rows: Some(24),
            permission_mode: None,
            model: None,
            reasoning_effort: None,
            resume_session_uuid: Some(sid.into()),
            memory_context: None,
            extra_args: None,
            prompt: None,
            headless: false,
            runtime: None,
            title: None,
            term_theme: None,
            system_prompt: None,
        };
        let id = create_session(axum::Extension(Arc::clone(&ctx)), axum::Json(req))
            .await
            .unwrap()
            .id;
        let g = ctx.sessions.lock();
        let session = &g[&id];
        assert_eq!(session.session_id.as_deref(), Some(sid), "{key} restored uuid");
        let pos = session
            .args
            .iter()
            .position(|arg| arg == resume_flag)
            .unwrap_or_else(|| panic!("{key} missing {resume_flag} in {:?}", session.args));
        assert_eq!(session.args[pos + 1], sid, "{key} resume target");
        assert!(
            !session.args.iter().any(|arg| arg == "--session-id"),
            "{key} must not inject --session-id on resume"
        );
        session.pty.as_ref().unwrap().kill();
    }
}

/// Claude Code 2.1 footers: auto mode must not read as default.
#[test]
fn detect_mode_reads_claude_cycle_footers() {
    for (footer, mode) in [
        ("⏵⏵ auto mode on (shift+tab to cycle)", PermissionMode::Auto),
        ("⏸ manual mode on · ? for shortcuts", PermissionMode::Default),
        ("⏵⏵ accept edits on (shift+tab to cycle)", PermissionMode::AcceptEdits),
        ("⏸ plan mode on (shift+tab to cycle)", PermissionMode::Plan),
        ("⏵⏵ bypass permissions on (shift+tab to cycle)", PermissionMode::BypassPermissions),
    ] {
        assert_eq!(detect_mode(footer), Some(mode), "{footer}");
    }
}


#[test]
fn history_cursor_does_not_skip_same_millisecond_events_or_acp_revisions() {
    let bus = BridgeBus::new();
    let mut first = EventEnvelope::new(1, "message", json!({"source":"acp","id":"one","text":"partial"}));
    first.ts = 100;
    bus.emit(first.clone());
    let mut tool = EventEnvelope::new(1, "tool_use", json!({"name":"read"}));
    tool.ts = 100;
    bus.emit(tool);
    let page = bus.history_for(1, 0, 1, None);
    assert_eq!(page[0].ts, 100);
    let cursor = page[0].ts + 1;
    first.payload["text"] = json!("final");
    bus.emit(first);
    let rest = bus.history_for(1, cursor, 10, None);
    assert_eq!(rest.len(), 2);
    assert_eq!(rest[0].r#type, "tool_use");
    assert_eq!(rest[1].payload["text"], "final");
    assert!(rest[0].ts < rest[1].ts);
}

#[test]
fn event_envelope_deserializes_forward_compatibly_and_projects_to_stream_envelope() {
    let raw = json!({
        "protocol_version": "v1",
        "schema_version": 1,
        "seq": 91,
        "upstream_seq": 42,
        "node_id": "desktop-1",
        "session_id": 7,
        "ts": 1234,
        "type": "message",
        "payload": {"text": "hello"},
        "future_wire_field": true
    });
    let env: EventEnvelope = serde_json::from_value(raw.clone()).unwrap();
    assert_eq!(env.protocol_version, "v1");
    assert_eq!(env.seq, Some(91));
    assert_eq!(env.upstream_seq, Some(42));
    assert_eq!(env.node_id.as_deref(), Some("desktop-1"));
    assert_eq!(serde_json::to_value(&env).unwrap()["upstream_seq"], 42);

    let stream = env.to_stream_envelope();
    assert_eq!(stream.seq, 91);
    assert_eq!(stream.upstream_seq, Some(42));
    assert_eq!(stream.node_id.as_deref(), Some("desktop-1"));
    assert_eq!(stream.session_id.as_deref(), Some("7"));
    assert_eq!(stream.kind, "message");
    assert_eq!(stream.payload["text"], "hello");

    // A legacy producer sets only the required wire fields.
    let legacy: EventEnvelope = serde_json::from_value(json!({
        "session_id": 7, "ts": 1, "type": "meta", "payload": {}
    }))
    .unwrap();
    assert_eq!(legacy.protocol_version, "v1");
    assert_eq!(legacy.upstream_seq, None);
    assert_eq!(legacy.node_id, None);
}

#[test]
fn bus_history_after_seq_is_exclusive_and_keeps_timestamp_cursor() {
    let bus = BridgeBus::new();
    for i in 0..4 {
        bus.emit(EventEnvelope::new(7, "message", json!({"i": i})));
    }
    let all = bus.history_for(7, 0, 100, None);
    assert_eq!(all.len(), 4);
    let second_seq = all[1].seq.unwrap();
    let after = bus.history_for(7, 0, 100, Some(second_seq));
    assert_eq!(after.len(), 2);
    assert_eq!(after[0].payload["i"], 2);
    assert_eq!(after[1].payload["i"], 3);
    // Both cursors compose; an old `from` timestamp cursor still applies.
    let from = all[2].ts;
    assert_eq!(bus.history_for(7, from, 100, Some(0)).len(), 2);
    assert!(bus.history_for(7, 0, 100, Some(1000)).is_empty());
}

#[tokio::test]
async fn history_route_reports_seq_cursors_and_accepts_after_seq() {
    let ctx = build_test_ctx(Config::default(), "seq-history-token".into());
    for i in 0..3 {
        ctx.bus.emit(EventEnvelope::new(9, "message", json!({"i": i})));
    }
    let router = build_router(ctx.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let client = reqwest::Client::new();
    let get = |url: String| {
        let client = client.clone();
        async move {
            client
                .get(url)
                .bearer_auth("seq-history-token")
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap()
                .json::<Value>()
                .await
                .unwrap()
        }
    };

    let base = get(format!("http://{addr}/api/v1/sessions/9/history")).await;
    let events = base["events"].as_array().unwrap();
    assert_eq!(events.len(), 3);
    assert_eq!(base["latest_seq"], json!(ctx.bus.latest_seq()));
    assert_eq!(base["cursor_seq"], events.last().unwrap()["seq"]);
    assert!(base["next_from"].is_u64());

    let cursor = events[0]["seq"].as_u64().unwrap();
    let incremental = get(format!(
        "http://{addr}/api/v1/sessions/9/history?after_seq={cursor}"
    ))
    .await;
    let inc = incremental["events"].as_array().unwrap();
    assert_eq!(inc.len(), 2);
    assert_eq!(inc[0]["payload"]["i"], 1);
    assert_eq!(incremental["cursor_seq"], inc.last().unwrap()["seq"]);
    task.abort();
}

#[test]
fn peer_link_token_rest_whitelist_is_path_scoped() {
    for path in [
        "/api/v1/sessions",
        "/api/v1/sessions/42/input",
        "/api/v1/backends",
        "/api/v1/backends/codex/models",
        "/api/v1/fs/list",
        "/api/v1/worker/inventory",
        "/api/v1/workspaces",
        "/api/v1/shells/1/snapshot",
    ] {
        assert!(peer_path_allowed(path), "allow {path}");
    }
    for path in [
        "/api/v1/nodes",
        "/api/v1/nodes/remote/sessions",
        "/api/v1/messaging/workbench/peers",
        "/api/v1/messaging/workbench/documents/ssh-hosts",
        "/api/v1/host/reload",
        "/api/v1/host/status",
        "/api/v1/sessions-ish",
        "/api/v1/backends-extra",
        "/api/v1/workspaces/and-more",
        "/api/v1/hosts",
        "/api/v1/hosts/deploy",
        "/api/v1/hosts/remote/exec",
        "/api/v1/hosts/remote/upload",
        "/api/v1/hosts/ops/id/cancel",
    ] {
        assert!(!peer_path_allowed(path), "block {path}");
    }
}

#[tokio::test]
async fn workbench_ctx_serves_memory_counts_without_eager_vault_open() {
    let ctx = build_test_ctx(Config::default(), "memory-parity-token".into());
    assert!(ctx.memory.is_none(), "the unified service opens the vault lazily");
    let Json(status) = crate::host_status(
        axum::Extension(ctx.clone()),
        axum::Extension(crate::direct_pairing::DirectPairings::default()),
    )
    .await;
    assert!(status["memory"].is_object(), "host/status reports memory counts");
    assert!(status["memory"]["pending"].is_number() || status["memory"]["pending"].is_null());
    assert!(ctx.active_memory_if_open().is_some(), "watcher observes the opened handle");
}

#[cfg(unix)]
#[tokio::test]
async fn create_session_pa_brief_persona_fallback_accepts_kira_and_legacy_pa_titles() {
    use std::os::unix::fs::PermissionsExt;
    let tmp = tempfile::tempdir().unwrap();
    let cli = tmp.path().join("pa-brief-cli");
    let log_dir = tmp.path().join("logs");
    std::fs::create_dir_all(&log_dir).unwrap();
    std::fs::write(
        &cli,
        format!(
            "#!/bin/sh\nout=\"{}/$KODE_SESSION_ID.log\"\nprintf '%s\\n' \"$@\" > \"$out\"\nhead -n 8 >> \"$out\" 2>/dev/null &\nsleep 1\n",
            log_dir.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o755)).unwrap();

    let mut config = Config::default();
    let mut backend = config.backends["codex"].clone();
    backend.command = cli.to_string_lossy().into_owned();
    backend.args.clear();
    backend.model_flag = None;
    backend.permission_mode_flag = None;
    backend.default_model = None;
    backend.acp = None;
    config.backends.insert("pa-brief-fixture".into(), backend);

    let ctx = build_test_ctx(config, "test-pa-brief-fallback".into());
    for (title, expect_brief) in [("Kira", true), ("PA", true), ("Ordinary", false)] {
        let req = CreateSessionReq {
            agent_authority_node_id: None,
            naming_prompt: None,
            transport: Some("pty".into()),
            backend_key: "pa-brief-fixture".into(),
            cwd: Some(tmp.path().to_string_lossy().into_owned()),
            cols: Some(80),
            rows: Some(24),
            permission_mode: None,
            model: None,
            reasoning_effort: None,
            resume_session_uuid: None,
            memory_context: None,
            extra_args: None,
            prompt: Some("hello world".into()),
            headless: false,
            runtime: None,
            title: Some(title.into()),
            term_theme: None,
            system_prompt: Some("alter-ego persona".into()),
        };
        let Json(dto) = create_session(axum::Extension(Arc::clone(&ctx)), axum::Json(req))
            .await
            .expect("create_session should succeed");
        let log_file = log_dir.join(format!("{}.log", dto.id));
        let captured = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let text = std::fs::read_to_string(&log_file).unwrap_or_default();
                if text.contains("hello world") {
                    break text;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .expect("captured prompt");
        assert_eq!(
            captured.contains("<pa-brief>") && captured.contains("alter-ego persona"),
            expect_brief,
            "title={title} captured={captured}"
        );
    }
}
