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
    let config = resource(&hub, "config", None).unwrap();
    assert_eq!(config["reflection_cron"], "0 23 * * *");
    assert!(dir.join("CLAUDE.md").is_file());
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
    assert!(!agent["content"].as_str().unwrap().contains("override"));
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
        assert!(!pa_reflection::signal(&hub, text, "", "", ""));
    }
    assert_eq!(
        fs::read_to_string(dir.join("signal_queue.jsonl")).unwrap(),
        ""
    );
    for _ in 0..2 {
        assert!(pa_reflection::signal(
            &hub,
            "不对，必须本地优先",
            "password=123",
            "",
            "reviewer"
        ))
    }
    let run = |dry| {
        crate::mobile_setup::execute(
            ctx.clone(),
            "pa.documents",
            json!({"method":"POST","path":"reflections/run","body":{"dry_run":dry}}),
        )
    };
    assert_eq!(run(true).await.0, 200);
    assert!(ext::pa_proposals(&hub, true).unwrap().is_empty());
    let (status, report) = run(false).await;
    assert_eq!(status, 200, "{report}");
    assert_eq!(report["summary"]["rework_wasted_tokens"], 70);
    assert_eq!(report["summary"]["proposals_created_count"], 1);
    assert_eq!(report["summary"]["sop_updates_count"], 1);
    assert!(report["digest"].to_string().len() <= 8192);
    assert!(report["markdown"].as_str().unwrap().contains("四维 Token"));
    assert!(dir
        .join("reflections")
        .join(format!("{}.md", report["date"].as_str().unwrap()))
        .is_file());
    assert!(fs::read_to_string(dir.join("SOP.md"))
        .unwrap()
        .contains("本地优先"));
    let proposals = ext::pa_proposals(&hub, true).unwrap();
    assert_eq!(proposals[0].category, "architecture_smell");
    assert!(proposals[0].evidence.contains("fix: a"));
    assert_eq!(run(false).await.1["summary"]["proposals_created_count"], 0);
    ext::pa_review(&hub, &proposals[0].id, "approve_once", None).unwrap();
}

#[tokio::test]
async fn batch_signal_threshold_dedup_and_delta() {
    let tmp = tempfile::tempdir().unwrap();
    let ctx = crate::build_test_ctx(crate::Config::default(), "fixture".into());
    let hub = Hub::open(
        super::super::Config {
            node_id: "batch-test".into(),
            database: tmp.path().join("batch.sqlite"),
            peers: vec![],
        },
        &ctx,
    )
    .unwrap();
    resource(&hub, "config", Some(&json!({"signal_batch_threshold":2}))).unwrap();
    let snapshot = || PaProfilePromptSlice {
        documents: super::super::pa_home::prompt(&hub),
        ..Default::default()
    };
    let before = snapshot();
    pa_reflection::signal(&hub, "必须记得 review", "password=hidden", "", "");
    assert!(snapshot().delta(&before, 1).is_none());
    pa_reflection::signal(&hub, "必须记得 review", "password=hidden", "", "");
    let after = snapshot();
    let delta = after.delta(&before, 2).unwrap();
    assert!(delta.contains("<pa-profile-delta") && delta.contains("必须记得 review"));
    assert!(after.delta(&after, 2).is_none());
    let sop = resource(&hub, "files/SOP.md", None).unwrap();
    assert_eq!(
        sop["content"]
            .as_str()
            .unwrap()
            .matches("必须记得 review")
            .count(),
        1
    );
    let queue = fs::read_to_string(tmp.path().join("pa/signal_queue.jsonl")).unwrap();
    assert!(!queue.contains("hidden"));
    assert!(queue
        .lines()
        .all(|l| serde_json::from_str::<Value>(l).unwrap()["consumed"] == true));
    let bad = resource(
        &hub,
        "files/SOP.md",
        Some(&json!({"content":"stale","expected_sha256":"no"})),
    )
    .unwrap_err();
    assert_eq!(bad.0, 409);
    let _busy = hub.reflection_lock.lock().await;
    assert_eq!(
        pa_reflection::run(&ctx, &hub, json!({}), false)
            .await
            .unwrap_err()
            .0,
        409
    );
}
