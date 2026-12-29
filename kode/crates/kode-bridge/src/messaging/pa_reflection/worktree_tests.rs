use super::*;

fn git(dir: &Path, args: &[&str]) {
    let output = Command::new("git")
        .current_dir(dir)
        .args([
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.invalid",
            "-c",
            "commit.gpgsign=false",
        ])
        .args(args)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}

fn fix(dir: &Path, name: &str) {
    fs::write(dir.join("src/a.rs"), name).unwrap();
    git(dir, &["add", "src/a.rs"]);
    git(dir, &["commit", "-m", &format!("fix: {name}")]);
}

fn fixture(root: &Path) -> (Arc<Ctx>, Arc<Hub>) {
    let ctx = crate::build_test_ctx(crate::Config::default(), "fixture".into());
    let hub = Hub::open(
        super::super::Config {
            node_id: "pa-test".into(),
            database: root.join("test.sqlite"),
            peers: vec![],
        },
        &ctx,
    )
    .unwrap();
    let repo = root.join("main");
    fs::create_dir_all(repo.join("src")).unwrap();
    git(&repo, &["init"]);
    fix(&repo, "one");
    fix(&repo, "two");
    for name in ["first", "second"] {
        git(
            &repo,
            &[
                "worktree",
                "add",
                "--detach",
                root.join(name).to_str().unwrap(),
                "HEAD",
            ],
        );
    }
    hub.store.save_document("workspaces", 0, json!({
        "global":{"workspaceIds":["main","first","second"]},
        "tables":{"workspaces":{
            "main":{"path":repo}, "first":{"path":root.join("first")}, "second":{"path":root.join("second")}
        }}
    })).unwrap();
    (ctx, hub)
}

#[tokio::test]
async fn shared_streak_creates_one_pair_even_when_the_representative_changes() {
    let tmp = tempfile::tempdir().unwrap();
    let (_ctx, hub) = fixture(tmp.path());
    let report = aggregate(&hub, false).unwrap();
    assert_eq!(report["summary"]["architecture_smells_count"], 1);
    assert_eq!(report["summary"]["proposals_created_count"], 2);
    let before = ext::pa_proposals(&hub, true).unwrap();
    assert_eq!(before.len(), 2);
    let path = &before[0].payload["evidence"]["workspace"];
    let other = if path == tmp.path().join("first").to_str().unwrap() {
        "second"
    } else {
        "first"
    };
    hub.store.save_document("workspaces",1,json!({
        "global":{"workspaceIds":["only"]},"tables":{"workspaces":{"only":{"path":tmp.path().join(other)}}}
    })).unwrap();
    let report = aggregate(&hub, false).unwrap();
    assert_eq!(report["summary"]["architecture_smells_count"], 1);
    assert_eq!(report["summary"]["proposals_created_count"], 0);
    assert_eq!(json!(ext::pa_proposals(&hub, true).unwrap()), json!(before));
}

#[tokio::test]
async fn branch_specific_commit_keeps_both_streaks() {
    let tmp = tempfile::tempdir().unwrap();
    let (_ctx, hub) = fixture(tmp.path());
    fix(&tmp.path().join("second"), "branch");
    let report = aggregate(&hub, false).unwrap();
    assert_eq!(report["summary"]["architecture_smells_count"], 2);
    assert_eq!(report["summary"]["proposals_created_count"], 4);
    let rows = ext::pa_proposals(&hub, true).unwrap();
    for category in ["architecture_smell", "verification_dod"] {
        let mut evidence: Vec<_> = rows
            .iter()
            .filter(|r| r.category == category)
            .map(|r| commit_preview(&r.payload["evidence"]))
            .collect();
        evidence.sort_by_key(Vec::len);
        assert_eq!(evidence.len(), 2);
        assert_eq!(evidence[0].len(), 2);
        assert_eq!(evidence[1][1..], evidence[0]);
    }
}

#[tokio::test]
async fn legacy_pending_sibling_keys_are_respected_per_category() {
    let tmp = tempfile::tempdir().unwrap();
    let (_ctx, hub) = fixture(tmp.path());
    let root = tmp.path().join("second");
    let (_, smell) = hotspots(root.to_str().unwrap(), 2, 0).pop().unwrap();
    for (category, parts) in [
        ("architecture_smell", json!([root, smell["module"]])),
        ("verification_dod", json!(["dod", root, smell["module"]])),
    ] {
        let key = hash(&parts.to_string());
        assert!(ext::architecture_proposal(
            &hub,
            &key,
            "legacy",
            json!({
                "category":category,"evidence":smell,"dedup_key":key
            })
        )
        .unwrap());
    }
    let before = ext::pa_proposals(&hub, true).unwrap();
    let report = aggregate(&hub, false).unwrap();
    assert_eq!(report["summary"]["architecture_smells_count"], 1);
    assert_eq!(report["summary"]["proposals_created_count"], 0);
    assert_eq!(json!(ext::pa_proposals(&hub, true).unwrap()), json!(before));
    fix(&root, "new evidence");
    assert_eq!(
        aggregate(&hub, false).unwrap()["summary"]["proposals_created_count"],
        2
    );
}

#[tokio::test]
async fn identity_includes_commits_beyond_the_preview() {
    let tmp = tempfile::tempdir().unwrap();
    let (_ctx, _hub) = fixture(tmp.path());
    let root = tmp.path().join("main");
    for i in 3..=13 {
        fix(&root, &i.to_string());
    }
    let (streak, smell) = hotspots(root.to_str().unwrap(), 2, 0).pop().unwrap();
    let preview = commit_preview(&smell);
    assert_eq!(preview.len(), 12);
    assert!(streak.starts_with(&preview.concat()));
    assert_eq!(streak.len(), 13 * preview[0].len());
}
