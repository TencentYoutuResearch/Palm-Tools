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
    fs::write(
        dir.join("src/a.rs"),
        format!("{}{name}", "code\n".repeat(2100)),
    )
    .unwrap();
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
    fs::write(repo.join("src/a.rs"), "initial").unwrap();
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-m", "feat: seed"]);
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
async fn reflection_caps_pending_proposals_across_scans() {
    let tmp = tempfile::tempdir().unwrap();
    let (_ctx, hub) = fixture(tmp.path());
    let repo = tmp.path().join("cap");
    fs::create_dir(&repo).unwrap();
    git(&repo, &["init"]);
    let files: Vec<_> = (0..60)
        .map(|index| repo.join(format!("module-{index}/code.rs")))
        .collect();
    for file in &files {
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, "initial").unwrap();
    }
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-m", "feat: seed modules"]);
    for fix in ["one", "two"] {
        let content = format!("{}{fix}", "code\n".repeat(2100));
        for file in &files {
            fs::write(file, &content).unwrap();
        }
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-m", &format!("fix: {fix}")]);
    }
    hub.store
        .save_document(
            "workspaces",
            1,
            json!({
                "global":{"workspaceIds":["main"]},
                "tables":{"workspaces":{"main":{"path":repo}}}
            }),
        )
        .unwrap();

    assert!(ext::architecture_proposal(
        &hub,
        "legacy-dod",
        "Legacy acceptance rule",
        json!({"category":"verification_dod","dedup_key":"legacy-dod"})
    )
    .unwrap());
    let report = aggregate(&hub, false).unwrap();
    assert_eq!(report["summary"]["architecture_smells_count"], 60);
    assert_eq!(report["summary"]["proposals_created_count"], 4);
    let pending = ext::pa_proposals(&hub, true).unwrap();
    assert_eq!(pending.len(), 5);

    assert_eq!(
        aggregate(&hub, false).unwrap()["summary"]["proposals_created_count"],
        0
    );
    assert_eq!(json!(ext::pa_proposals(&hub, true).unwrap()), json!(pending));
    let reviewed = pending
        .iter()
        .find(|p| p.category == "architecture_smell")
        .unwrap();
    ext::pa_review(&hub, &reviewed.id, "ignore_demote", None).unwrap();

    assert_eq!(
        aggregate(&hub, false).unwrap()["summary"]["proposals_created_count"],
        1
    );
    let refilled = ext::pa_proposals(&hub, true).unwrap();
    assert_eq!(refilled.len(), 5);
    assert!(refilled.iter().all(|p| p.id != reviewed.id));
    assert_eq!(ext::pa_proposals(&hub, false).unwrap().len(), 6);
}

#[tokio::test]
async fn shared_streak_creates_one_decision_even_when_the_representative_changes() {
    let tmp = tempfile::tempdir().unwrap();
    let (_ctx, hub) = fixture(tmp.path());
    let report = aggregate(&hub, false).unwrap();
    assert_eq!(report["summary"]["architecture_smells_count"], 1);
    assert_eq!(report["summary"]["proposals_created_count"], 1);
    let before = ext::pa_proposals(&hub, true).unwrap();
    assert_eq!(before.len(), 1);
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
    let result = ext::pa_review(&hub, &before[0].id, "approve_once", None).unwrap();
    assert_eq!(result.payload["user_review"]["outcome"], "approve");
    assert_eq!(
        aggregate(&hub, false).unwrap()["summary"]["proposals_created_count"],
        0
    );
}

#[tokio::test]
async fn branch_specific_commit_keeps_both_streaks() {
    let tmp = tempfile::tempdir().unwrap();
    let (_ctx, hub) = fixture(tmp.path());
    fix(&tmp.path().join("second"), "branch");
    let report = aggregate(&hub, false).unwrap();
    assert_eq!(report["summary"]["architecture_smells_count"], 2);
    assert_eq!(report["summary"]["proposals_created_count"], 1);
    assert!(report["pre_review"]
        .as_array()
        .unwrap()
        .iter()
        .any(|r| r["outcome"] == "duplicate"));
    let rows = ext::pa_proposals(&hub, true).unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].category, "architecture_smell");
    assert_eq!(rows[0].payload["pre_review"]["gap"]["current"], 2101);
    let result = ext::pa_review(&hub, &rows[0].id, "ignore_demote", None).unwrap();
    assert_eq!(result.payload["user_review"]["outcome"], "reject");
    fix(&tmp.path().join("second"), "again");
    assert_eq!(
        aggregate(&hub, false).unwrap()["summary"]["proposals_created_count"],
        0
    );
    assert!(ext::pa_proposals(&hub, true).unwrap().is_empty());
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
        1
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

#[tokio::test]
async fn repaired_files_do_not_escape_triage() {
    let tmp = tempfile::tempdir().unwrap();
    let (_ctx, hub) = fixture(tmp.path());
    for name in ["main", "first", "second"] {
        fs::write(tmp.path().join(name).join("src/a.rs"), "small").unwrap();
    }
    assert_eq!(
        aggregate(&hub, false).unwrap()["pre_review"][0]["outcome"],
        "reject"
    );
    assert!(ext::pa_proposals(&hub, true).unwrap().is_empty());
}

// Offline replay. The daily JSON digest is truncated, so read the full markdown
// and resolve historical blobs in an explicitly supplied single repository.
// Never follow workspace paths in the report or load post-run user decisions.
#[test]
#[ignore = "requires a local reflection markdown file and its Git repository"]
fn replay_reflection() {
    let root = std::env::var("REPLAY_REPO").unwrap();
    let report = fs::read_to_string(std::env::var("REPLAY_MD").unwrap()).unwrap();
    let saved: Vec<Value> =
        serde_json::from_slice(&fs::read(std::env::var("REPLAY_PROPOSALS").unwrap()).unwrap())
            .unwrap();
    let mut seen = HashSet::new();
    let mut old = HashSet::new();
    let mut counts = BTreeMap::new();
    for block in report.split("\n- ").skip(1) {
        let mut rows = block.lines();
        let (workspace, module) = rows.next().unwrap().split_once(" · ").unwrap();
        let mut smell = saved
            .iter()
            .map(|row| &row["payload"]["evidence"])
            .find(|e| e["workspace"] == workspace && e["module"] == module)
            .unwrap()
            .clone();
        // The legacy key could merge different streaks in one directory.
        let shas = rows
            .take_while(|l| l.starts_with("  - "))
            .map(|l| l.split('`').nth(1).unwrap())
            .collect::<Vec<_>>();
        let preview = commit_preview(&smell);
        if preview.len() != shas.len()
            || !preview
                .iter()
                .zip(&shas)
                .all(|(full, short)| full.starts_with(short))
        {
            // Recover the other streak from commit records in sibling checkouts.
            smell["commits"] = Value::Array(
                shas.into_iter()
                    .map(|sha| {
                        saved
                            .iter()
                            .map(|row| &row["payload"]["evidence"])
                            .filter(|e| e["module"] == module)
                            .flat_map(|e| e["commits"].as_array().unwrap())
                            .find(|c| c["commit"].as_str().unwrap().starts_with(sha))
                            .unwrap()
                            .clone()
                    })
                    .collect(),
            );
        }
        for category in ["architecture_smell", "verification_dod"] {
            old.insert((category.to_string(), legacy_key(category, &smell)));
        }
        smell["workspace"] = json!(root);
        let review = triage::review(&smell, Path::new(&root), &HashSet::new(), &mut seen, false);
        *counts.entry(plain(&review["outcome"])).or_insert(0) += 1;
        if review["outcome"] == "approve" {
            println!("architecture_smell {review}");
        }
    }
    println!("old={} new={counts:?}", old.len());
    assert!(!old.is_empty());
    assert_eq!(saved.len(), old.len());
    for row in saved {
        assert!(old.remove(&(plain(&row["category"]), plain(&row["payload"]["dedup_key"]))));
    }
}

#[tokio::test]
async fn pa_home_git_history_is_never_a_project_hotspot() {
    let tmp = tempfile::tempdir().unwrap();
    let (_ctx, hub) = fixture(tmp.path());
    let home = ensure_pa_home(&hub).unwrap();
    let repo = tmp.path().join("main");
    git(&home, &["init"]);
    fs::create_dir_all(home.join("src")).unwrap();
    fs::copy(repo.join("src/a.rs"), home.join("src/a.rs")).unwrap();
    git(&home, &["add", "."]);
    git(&home, &["commit", "-m", "feat: seed"]);
    fix(&home, "three");
    fix(&home, "four");
    hub.store.save_document("workspaces", 1, json!({
        "global":{"workspaceIds":["pa"]},"tables":{"workspaces":{"pa":{"path":home}}}
    })).unwrap();
    assert_eq!(aggregate(&hub, false).unwrap()["summary"]["architecture_smells_count"], 0);
}
