use super::super::{ext, pa_home::resource, pa_reflection};
use super::*;
use std::{fs, process::Command};

#[tokio::test]
async fn alter_ego_local_documents_and_review() {
    let tmp = tempfile::tempdir().unwrap();
    let ctx = crate::build_test_ctx(crate::Config::default(), "fixture".into());
    let hub = Hub::open(
        super::super::Config {
            node_id: "pa-test".into(),
            database: tmp.path().join("test.sqlite"),
            peers: vec![],
        },
        &ctx,
    )
    .unwrap();
    let dir = tmp.path().join("pa");
    #[cfg(unix)]
    {
        let elsewhere = tmp.path().join("elsewhere");
        fs::create_dir(&elsewhere).unwrap();
        std::os::unix::fs::symlink(&elsewhere, &dir).unwrap();
        assert!(resource(&hub, "config", None).is_err());
        assert_eq!(fs::read_dir(&elsewhere).unwrap().count(), 0);
        fs::remove_file(&dir).unwrap();
    }
    let config = resource(&hub, "config", None).unwrap();
    let handwritten = "handwritten\n<!-- kode:pa-persona:start -->\nnotes";
    for name in ["AGENT.md","SOP.md","pa.json"] {
        let path=dir.join(name);
        #[cfg(unix)] {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&path).unwrap().permissions().mode()&0o777,0o444);
        }
        assert_eq!(fs::write(path,"unapproved").unwrap_err().kind(),std::io::ErrorKind::PermissionDenied);
    }
    assert_eq!(super::super::pa_home::request(ctx.clone(),"PUT","files/SOP.md",json!({"content":"x","expected_version":1})).await.unwrap_err().0,403);
    super::super::pa_home::write(&dir.canonicalize().unwrap(),"AGENT.md",handwritten).unwrap();
    fs::write(dir.join("AGENTS.md"), "native notes").unwrap();
    assert_eq!(
        resource(&hub, "files/AGENT.md", None).unwrap()["content"],
        handwritten
    );
    assert_eq!(
        fs::read_to_string(dir.join("AGENT.md")).unwrap(),
        handwritten
    );
    assert_eq!(
        super::super::pa_home::request(ctx.clone(), "PUT", "files/SOP.md", json!({"content":""}))
            .await
            .unwrap_err()
            .0,
        400
    );

    assert_eq!(config["reflection_cron"], "0 23 * * *");
    assert_eq!(fs::read_to_string(dir.join("CLAUDE.md")).unwrap(), "@AGENTS.md\n");
    let native = fs::read_to_string(dir.join("AGENTS.md")).unwrap();
    assert_eq!(native.matches(handwritten).count(), 1);
    assert!(native.ends_with("native notes"));
    assert!(!dir.join("MEMORY.md").exists());
    assert!(!dir.join("signal_queue.jsonl").exists());
    for path in [
        "files/..",
        "files/../AGENT.md",
        "files/..\\SOP.md",
        "files/pa.json",
        "files/%2e%2e",
        "reflections/2026-02-29",
        "reflections/../../x",
    ] {
        assert_eq!(resource(&hub, path, None).unwrap_err().0, 400);
    }
    assert_eq!(
        resource(&hub, "config", Some(&json!({"reflection_cron":"invalid"})))
            .unwrap_err()
            .0,
        400
    );
    assert_eq!(
        resource(&hub, "config", Some(&json!({"expected_version":99})))
            .unwrap_err()
            .0,
        409
    );
    let agent=resource(&hub,"files/AGENT.md",Some(&json!({"content":"handwritten\n<!-- kode:pa-persona:start -->override<!-- kode:pa-persona:end -->"}))).unwrap();
    assert!(agent["content"].as_str().unwrap().contains("override"));
    let prior = resource(&hub, "files/SOP.md", None).unwrap();
    resource(
        &hub,
        "files/SOP.md",
        Some(&json!({"content":"fixture rules","expected_sha256":prior["sha256"]})),
    )
    .unwrap();
    assert_eq!(
        resource(
            &hub,
            "files/SOP.md",
            Some(&json!({"content":"overwrite","expected_version":prior["version"]}))
        )
        .unwrap_err()
        .0,
        409
    );
    let prompt = compile_pa_system_prompt(&ctx, &Default::default()).await;
    for token in [
        "handwritten",
        "fixture rules",
        "严禁亲自改代码",
        "pa_partner_dispatch",
    ] {
        assert!(prompt.contains(token))
    }
    let revisions = ext::pa_revision_view(&ctx, None, false).unwrap();
    let rev = revisions["revisions"]
        .as_array()
        .unwrap()
        .iter()
        .max_by_key(|r| r["version"].as_i64())
        .unwrap();
    ext::pa_revision_view(&ctx, Some(rev["revision_id"].as_str().unwrap()), false).unwrap();
    assert_eq!(
        resource(&hub, "files/SOP.md", None).unwrap()["content"],
        prior["content"]
    );
    // A legacy hand-written MEMORY.md is still readable for migration, but
    // there is no second memory editor: writes are refused.
    fs::write(dir.join("MEMORY.md"), "# legacy notes\n").unwrap();
    assert_eq!(
        resource(&hub, "files/MEMORY.md", None).unwrap()["content"],
        "# legacy notes\n"
    );
    assert_eq!(
        resource(&hub, "files/MEMORY.md", Some(&json!({"content":"new"})))
            .unwrap_err()
            .0,
        403
    );
    let repo = tmp.path().join("repo");
    fs::create_dir_all(repo.join("src")).unwrap();
    let git = |args: &[&str]| {
        assert!(Command::new("git")
            .current_dir(&repo)
            .args([
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@example.invalid",
                "-c",
                "commit.gpgsign=false"
            ])
            .args(args)
            .output()
            .unwrap()
            .status
            .success())
    };
    git(&["init"]);
    for f in ["a", "b"] {
        fs::write(repo.join("src").join(f), f).unwrap();
        git(&["add", "."]);
        git(&["commit", "-m", &format!("fix: {f}")]);
    }
    hub.store.save_document("workspaces",0,json!({"global":{"workspaceIds":["repo"]},"tables":{"workspaces":{"repo":{"path":repo}}}})).unwrap();
    let (revision, mut state) = load(&hub.store).unwrap();
    state.eval_ledger.push_back(TokenLedgerEntry {
        timestamp_ms: crate::now_ms(),
        workspace: repo.to_string_lossy().into_owned(),
        bot_id: "reviewer".into(),
        tokens: 70,
        input_tokens: 100,
        cached_tokens: 40,
        output_tokens: 10,
        corrected: true,
        ..Default::default()
    });
    save(&hub.store, revision, &state).unwrap();
    for text in [
        "Kode session message x from n/s:\n必须重做",
        "<pa-reflection>重做",
        "hello",
    ] {
        assert!(!pa_reflection::correction_hint(text));
    }
    assert!(pa_reflection::correction_hint("不对，必须本地优先"));
    let sop_before = resource(&hub, "files/SOP.md", None).unwrap()["content"].clone();
    let run = |dry| {
        crate::mobile_setup::execute(
            ctx.clone(),
            "pa.documents",
            json!({"method":"POST","path":"reflections/run","body":{"dry_run":dry,"code_health":true}}),
        )
    };
    assert_eq!(run(true).await.0, 200);
    assert!(ext::pa_proposals(&hub, true).unwrap().is_empty());
    let (status, report) = run(false).await;
    assert_eq!(status, 200, "{report}");
    assert_eq!(report["summary"]["rework_wasted_tokens"], 70);
    assert_eq!(report["summary"]["proposals_created_count"], 0);
    assert_eq!(report["summary"]["sop_updates_count"], 0);
    assert!(report["digest"].to_string().len() <= 8192);
    assert!(report["markdown"].as_str().unwrap().contains("四维 Token"));
    assert!(dir
        .join("reflections")
        .join(format!("{}.md", report["date"].as_str().unwrap()))
        .is_file());
    // Daily review never distills user text into SOP.md; hotspots only produce
    // approval-gated proposals.
    assert_eq!(resource(&hub, "files/SOP.md", None).unwrap()["content"], sop_before);
    assert!(!fs::read_to_string(dir.join("SOP.md")).unwrap().contains("本地优先"));
    let proposals = ext::pa_proposals(&hub, true).unwrap();
    assert!(ext::pa_open_tasks(&hub).is_empty());
    assert!(proposals.is_empty());
    assert_eq!(report["pre_review"][0]["outcome"], "reject");
    assert_eq!(run(false).await.1["summary"]["proposals_created_count"], 0);
}

#[tokio::test]
async fn reflection_never_writes_sop_without_approval() {
    let tmp = tempfile::tempdir().unwrap();
    let ctx = crate::build_test_ctx(crate::Config::default(), "fixture".into());
    let hub = Hub::open(
        super::super::Config {
            node_id: "reflection-test".into(),
            database: tmp.path().join("reflection.sqlite"),
            peers: vec![],
        },
        &ctx,
    )
    .unwrap();
    // The old signal queue is gone: corrections are classified locally for
    // the evaluation ledger only, and no SOP.md entry can be distilled.
    assert!(pa_reflection::correction_hint("不对，必须本地优先"));
    assert!(!pa_reflection::correction_hint("<pa-reflection>重做"));
    assert!(!pa_reflection::correction_hint("Kode session message x from n/s:\n必须重做"));
    let queue = tmp.path().join("pa/signal_queue.jsonl");
    assert!(!queue.exists());
    let sop_before = resource(&hub, "files/SOP.md", None).unwrap()["content"].clone();
    let (status, report) = crate::mobile_setup::execute(
        ctx.clone(),
        "pa.documents",
        json!({"method":"POST","path":"reflections/run","body":{}}),
    )
    .await;
    assert_eq!(status, 200, "{report}");
    assert_eq!(report["summary"]["sop_updates_count"], 0);
    assert!(report["markdown"].as_str().unwrap().contains("用户批准后"));
    assert_eq!(resource(&hub, "files/SOP.md", None).unwrap()["content"], sop_before);
    assert!(!queue.exists());
    // Private scopes no longer need a queue purge; the host-side digest gate
    // reads them from the authoritative profile.
    let (revision, mut state) = load(&hub.store).unwrap();
    state.profile.private_scopes.push(PaPrivateScope {
        scope_kind: kode_relay_protocol::PaPrivateScopeKind::Session,
        scope_id: "runtime".into(),
        pa_private: true,
    });
    save(&hub.store, revision, &state).unwrap();
    let privacy_guard = super::INCOGNITO_TEST_LOCK.lock().await;
    assert_eq!(super::super::pa_local::private_session_ids(&hub), vec!["runtime".to_owned()]);
    drop(privacy_guard);
    // The reflection lock still guards concurrent runs.
    let _busy = hub.reflection_lock.lock().await;
    assert_eq!(
        pa_reflection::run(&ctx, &hub, json!({}), false)
            .await
            .unwrap_err()
            .0,
        409
    );
}

// Drop the whole server runtime, including upgraded sockets and HTTP keep-alives.
#[tokio::test]
async fn pa_reconnect_rehydrates_empty_relay() {
    use crate::cloud_sync::CloudSyncManager;
    use kode_relay::{build_router, identity::StaticVerifier, RelayState, RelayTimings};
    use std::time::Duration;
    let tmp = tempfile::tempdir().unwrap();
    let start = |port: u16, db: &str| {
        let path = tmp.path().join(db);
        let (ready, addr) = std::sync::mpsc::channel();
        let (stop, done) = tokio::sync::oneshot::channel::<()>();
        let thread = std::thread::spawn(move || {
            tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async move{
                let relay=RelayState::new(StaticVerifier::new([("pa-token".into(),"user".into())]),RelayTimings::default()).with_state_db(path).unwrap();
                let listener=tokio::net::TcpListener::bind(("127.0.0.1",port)).await.unwrap();
                ready.send(listener.local_addr().unwrap().port()).unwrap();
                tokio::select!{_=done=>{},_=async{axum::serve(listener,build_router(relay)).await.unwrap()}=>panic!("unexpected shutdown")}
            });
        });
        (addr.recv().unwrap(), stop, thread)
    };
    let (port, stop, server) = start(0, "first.sqlite");
    let base = format!("http://127.0.0.1:{port}");
    let ctx = crate::build_test_ctx(Default::default(), "fixture".into());
    let hub = Hub::open(
        super::super::Config {
            node_id: "desktop".into(),
            database: tmp.path().join("bridge.sqlite"),
            peers: vec![],
        },
        &ctx,
    )
    .unwrap();
    let config = tmp.path().join("cloud.json");
    fs::write(&config,json!({"installation_id":"desktop","active_backend_id":"relay","backends":[{
        "id":"relay","name":"test","server_url":base,"kind":"account_relay",
        "account":{"issuer":"https://id.example.com","user_id":"user","access_token":"pa-token","refresh_token":"r","expires_at":crate::now_ms()+3600000}
    }]}).to_string()).unwrap();
    let manager = CloudSyncManager::isolated_for_test(ctx.clone(), config);
    resource(&hub, "config", Some(&json!({"name":"阿诺"}))).unwrap();
    resource(&hub, "files/SOP.md", Some(&json!({"content":"- verify"}))).unwrap();
    ext::architecture_proposal(
        &hub,
        "fixture",
        "fixture evidence",
        json!({"category":"architecture_smell"}),
    )
    .unwrap();
    let (rev, mut saved) = load(&hub.store).unwrap();
    saved.default_backend_key = Some("codex".into());
    saved.default_model = Some("fixture-model".into());
    saved.profile.version = 7;
    saved.relay_profile_version = Some(7);
    saved
        .profile
        .episode_tombstones
        .push(kode_relay_protocol::PaEpisodeTombstone {
            episode_id: "deleted".into(),
            deleted_at_ms: crate::now_ms() as i64,
        });
    save(&hub.store, rev, &saved).unwrap();
    manager.start_saved();
    let http = reqwest::Client::builder()
        .pool_max_idle_per_host(0)
        .build()
        .unwrap();
    let get = |path: &str| {
        let request = http
            .get(format!("{base}/api/v1/pa/{path}"))
            .bearer_auth("pa-token");
        async move {
            request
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
    let restored = || async {
        tokio::time::timeout(Duration::from_secs(20), async {
            loop {
                let v = get("state").await;
                if v["pa_state"]["primary_device_id"] == "desktop"
                    && v["name"] == "阿诺"
                    && v["pending_proposals_count"] == 1
                    && get("document-sync").await["git"].is_number()
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(get("state").await["pa_state"]["model"], "fixture-model");
        let profile = get("profile").await;
        assert_eq!(profile["version"], 7, "{profile}");
        assert!(profile["dod_rules"].as_array().is_none_or(Vec::is_empty));
        assert_eq!(profile["episode_tombstones"][0]["episode_id"], "deleted");
        assert_eq!(get("config").await["name"], "阿诺");
        assert_eq!(get("files/SOP.md").await["content"], "- verify");
        assert_eq!(
            get("proposals").await["proposals"][0]["evidence"],
            "fixture evidence"
        );
        assert_eq!(
            get("revisions").await["revisions"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert_eq!(get("git").await["branch"], "kode-pa");
    };
    restored().await;
    stop.send(()).unwrap();
    server.join().unwrap();
    let (_, stop, server) = start(port, "second.sqlite");
    restored().await;
    stop.send(()).unwrap();
    server.join().unwrap();
}
