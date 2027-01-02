//! Worktree lifecycle against real temporary repositories.
use super::*;
use std::sync::Arc;

struct Fixture {
    hub: Arc<Hub>,
    _ctx: Arc<crate::Ctx>,
    dir: tempfile::TempDir,
}
impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        let hub = Hub::open(super::super::Config { node_id: "worktree-test".into(), database: dir.path().join("backend.sqlite"), peers: vec![] }, &ctx).unwrap();
        let root = dir.path().join("managed");
        integrations::change(&hub, integrations::Change { worktree_root_dir: Some(root.to_string_lossy().into()), ..Default::default() }).unwrap();
        Self { hub, _ctx: ctx, dir }
    }
    fn path(&self, name: &str) -> PathBuf {
        normal(self.dir.path()).join(name)
    }
    /// A repository on `main` with one commit.
    fn repo(&self, name: &str) -> PathBuf {
        let repo = self.path(name);
        std::fs::create_dir_all(&repo).unwrap();
        sh(&repo, &["init", "-q", "-b", "main"]);
        configure(&repo);
        write(&repo, "README.md", "hello\n");
        write(&repo, "apps/palmx-products/README.md", "products\n");
        commit_all(&repo, "initial");
        repo
    }
    fn scan(&self, repo: &Path) -> Value {
        scan_fresh(&self.hub, &ScanQuery { repo: Some(repo.to_string_lossy().into()), session_id: None }).unwrap()
    }
    fn worktree(&self, repo: &Path, path: &Path) -> Value {
        let scanned = self.scan(repo);
        let path = key(path);
        scanned["repositories"][0]["worktrees"].as_array().unwrap().iter().find(|w| w["path"] == path.as_str()).cloned().unwrap_or(Value::Null)
    }
    fn create(&self, repo: &Path, branch: &str) -> PathBuf {
        let created = create(&self.hub, CreateInput { repo_path: repo.to_string_lossy().into(), branch: Some(branch.into()), ..Default::default() }).unwrap();
        PathBuf::from(created["path"].as_str().unwrap())
    }
}

fn configure(repo: &Path) {
    let hooks = repo.parent().unwrap().join(".no-hooks");
    std::fs::create_dir_all(&hooks).unwrap();
    for (name, value) in [("user.name", "Kode Test"), ("user.email", "kode@example.com"), ("commit.gpgsign", "false"), ("tag.gpgsign", "false"), ("core.autocrlf", "false"), ("core.hooksPath", hooks.to_str().unwrap())] {
        sh(repo, &["config", name, value]);
    }
}

fn sh(dir: &Path, args: &[&str]) -> String {
    let out = run(dir, args).unwrap();
    assert!(out.ok(), "git {args:?} in {}: {}", dir.display(), out.stderr);
    out.stdout.trim().to_owned()
}

fn write(dir: &Path, file: &str, text: &str) {
    let path = dir.join(file);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
}

fn commit_all(dir: &Path, message: &str) -> String {
    sh(dir, &["add", "-A"]);
    sh(dir, &["commit", "-q", "-m", message]);
    sh(dir, &["rev-parse", "HEAD"])
}

fn head(dir: &Path) -> String {
    sh(dir, &["rev-parse", "HEAD"])
}

#[tokio::test]
async fn drift_reports_clean_and_conflicting_commits_without_switching_branches() {
    let f = Fixture::new();
    let repo = f.repo("app");
    let child = f.create(&repo, "feat/topic");
    assert!(main_drift(&repo).is_none());
    assert!(main_drift(&child).unwrap().contains("behind by 0"));
    write(&repo, "README.md", "main");
    commit_all(&repo, "main");
    assert!(main_drift(&child).unwrap().contains("behind by 1, merge: clean"));
    write(&child, "README.md", "topic");
    let before = commit_all(&child, "topic");
    assert!(main_drift(&child).unwrap().contains("merge: conflicts"));
    assert_eq!(head(&child), before);
}

#[tokio::test]
async fn a_fresh_worktree_without_commits_is_clean_not_unmerged() {
    let f = Fixture::new();
    let repo = f.repo("app");
    let path = f.create(&repo, "feat/fresh");
    assert!(path.starts_with(f.path("managed").join("app")), "{}", path.display());
    assert!(path.ends_with("feat-fresh"));
    let w = f.worktree(&repo, &path);
    assert_eq!(w["lifecycle"], "clean", "{w}");
    assert_eq!(w["merge_evidence"]["source"], "unmodified");
    assert_eq!(w["base_branch"], "main");
    assert_eq!(w["base_commit"].as_str(), Some(head(&repo).as_str()));
    assert_eq!(w["is_kode_managed"], true);
    assert_eq!(w["cleanable"], true);
    assert_eq!(w["orphan_attention"], false);
    assert_eq!(w["merge_policy"], "sync_primary");
    // Metadata is readable by any git tool from the worktree's own config.
    assert_eq!(sh(&path, &["config", "--worktree", "--get", "kode.baseBranch"]), "main");
    assert_eq!(sh(&repo, &["config", "--bool", "extensions.worktreeConfig"]), "true");
    assert!(!run(&repo, &["config", "--worktree", "--get", "kode.baseBranch"]).unwrap().ok(), "the primary checkout carries no worktree metadata");

    // Retrying with the same request id returns the same worktree.
    let input = CreateInput { repo_path: repo.to_string_lossy().into(), request_id: Some("req-1".into()), purpose: Some("Login Fix".into()), ..Default::default() };
    let first = create(&f.hub, input.clone()).unwrap();
    let again = create(&f.hub, input).unwrap();
    assert_eq!(first["path"], again["path"]);
    assert!(first["branch"].as_str().unwrap().starts_with("kode/login-fix-"), "{}", first["branch"]);
}

#[tokio::test]
async fn ordinary_merge_is_found_by_ancestry_and_syncs_the_primary() {
    let f = Fixture::new();
    let repo = f.repo("app");
    let path = f.create(&repo, "feat/plain");
    write(&path, "src/a.rs", "fn a() {}\n");
    commit_all(&path, "add a");
    let w = f.worktree(&repo, &path);
    assert_eq!(w["lifecycle"], "active", "{w}");
    assert_eq!(w["ahead_of_base"], 1);
    assert_eq!(w["unpushed_count"], 1);
    assert_eq!(w["cleanable"], false);
    assert_eq!(w["orphan_attention"], true);

    sh(&repo, &["merge", "-q", "--ff-only", "feat/plain"]);
    let w = f.worktree(&repo, &path);
    assert_eq!(w["lifecycle"], "synced", "{w}");
    assert_eq!(w["merge_evidence"]["source"], "git_ancestor");
    assert_eq!(w["primary_synced"], true);
    assert_eq!(w["unpushed_count"], 0);
    assert_eq!(w["cleanable"], true);
}

#[tokio::test]
async fn rebased_cherry_picks_are_found_by_patch_id() {
    let f = Fixture::new();
    let repo = f.repo("app");
    let path = f.create(&repo, "feat/cherry");
    write(&path, "src/b.rs", "fn b() {}\n");
    let picked = commit_all(&path, "add b");
    write(&repo, "CHANGELOG.md", "unrelated\n");
    commit_all(&repo, "unrelated on main");
    sh(&repo, &["cherry-pick", picked.as_str()]);
    assert_ne!(head(&repo), picked, "the pick rewrote the SHA");
    let w = f.worktree(&repo, &path);
    assert_eq!(w["merge_evidence"]["source"], "cherry", "{w}");
    assert_eq!(w["lifecycle"], "synced");
    assert_eq!(w["cleanable"], true);
}

#[tokio::test]
async fn squash_merge_is_found_by_merge_tree_even_after_the_base_moved_on() {
    let f = Fixture::new();
    let repo = f.repo("app");
    let path = f.create(&repo, "feat/squash");
    write(&path, "src/c.rs", "fn c() {}\n");
    commit_all(&path, "add c");
    write(&path, "src/c.rs", "fn c() { println!(\"c\"); }\n");
    write(&path, "src/d.rs", "fn d() {}\n");
    commit_all(&path, "extend c, add d");
    sh(&repo, &["merge", "-q", "--squash", "feat/squash"]);
    sh(&repo, &["commit", "-q", "-m", "squashed feature"]);
    write(&repo, "docs/later.md", "after the squash\n");
    commit_all(&repo, "base moves on");
    let w = f.worktree(&repo, &path);
    assert_eq!(w["merge_evidence"]["source"], "merge_tree", "{w}");
    assert_eq!(w["lifecycle"], "synced");
    assert_eq!(w["primary_synced"], true);
    assert_eq!(w["cleanable"], true);
    // Squashed commits are not ancestors: still "ahead", but nothing is lost.
    assert_eq!(w["ahead_of_base"], 2);
    assert_eq!(w["unpushed_count"], 0);

    let cleaned = cleanup(&f.hub, CleanupInput { worktree_path: Some(path.to_string_lossy().into()), ..Default::default() }).unwrap();
    assert_eq!(cleaned["removed"][0]["branch_deleted"], false, "{cleaned}");
    assert!(!path.exists());
    assert!(resolve(&repo, "refs/heads/feat/squash").is_some());
}

#[tokio::test]
async fn squash_merge_is_found_even_after_later_edits_to_same_files() {
    let f = Fixture::new();
    let repo = f.repo("app");
    let path = f.create(&repo, "feat/squash-overwritten");
    write(&path, "src/c.rs", "fn c() { step_one(); }\n");
    commit_all(&path, "step one");
    write(&path, "src/c.rs", "fn c() { step_one(); step_two(); }\n");
    commit_all(&path, "step two");

    sh(&repo, &["merge", "-q", "--squash", "feat/squash-overwritten"]);
    sh(&repo, &["commit", "-q", "-m", "squash feat/squash-overwritten"]);
    // Subsequent commit on main rewrites the exact same lines so 3-way merge-tree conflicts.
    write(&repo, "src/c.rs", "fn c() { refactored_v2(); }\n");
    commit_all(&repo, "refactor c on main");

    let w = f.worktree(&repo, &path);
    assert_eq!(w["merge_evidence"]["source"], "merge_tree", "{w}");
    assert_eq!(w["lifecycle"], "synced");
    assert_eq!(w["primary_synced"], true);
    assert_eq!(w["cleanable"], true);
}

#[tokio::test]
async fn conflicting_unmerged_branch_stays_active() {
    let f = Fixture::new();
    let repo = f.repo("app");
    let path = f.create(&repo, "feat/conflict");
    write(&path, "src/c.rs", "fn c() { from_feature(); }\n");
    commit_all(&path, "feature edit");
    write(&repo, "src/c.rs", "fn c() { from_main(); }\n");
    commit_all(&repo, "main edit");
    let w = f.worktree(&repo, &path);
    assert_eq!(w["lifecycle"], "active", "{w}");
    assert!(w["merge_evidence"].is_null(), "{w}");
    assert_eq!(w["primary_synced"], false);
    assert_eq!(w["cleanable"], false);
}

/// `app` with an `origin` bare remote and a second clone `other` that pushes.
fn with_remote(f: &Fixture) -> (PathBuf, PathBuf) {
    let repo = f.repo("app");
    let remote = f.path("origin.git");
    sh(&f.path(""), &["init", "-q", "--bare", "-b", "main", remote.to_str().unwrap()]);
    sh(&repo, &["remote", "add", "origin", remote.to_str().unwrap()]);
    sh(&repo, &["push", "-q", "-u", "origin", "main"]);
    sh(&repo, &["remote", "set-head", "origin", "main"]);
    let other = f.path("other");
    sh(&f.path(""), &["-c", "core.autocrlf=false", "clone", "-q", remote.to_str().unwrap(), other.to_str().unwrap()]);
    configure(&other);
    (repo, other)
}

/// A repository that only tracks a remote named `github` has no `origin/HEAD`;
/// its default branch still follows the remote HEAD.
#[tokio::test]
async fn default_branch_follows_a_remote_head_without_origin() {
    let f = Fixture::new();
    let repo = f.repo("app");
    let remote = f.path("github.git");
    sh(&f.path(""), &["init", "-q", "--bare", "-b", "trunk", remote.to_str().unwrap()]);
    sh(&repo, &["remote", "add", "github", remote.to_str().unwrap()]);
    sh(&repo, &["push", "-q", "github", "main:trunk"]);
    sh(&repo, &["remote", "set-head", "github", "trunk"]);
    assert_eq!(default_remote(&repo).as_deref(), Some("github"));
    assert_eq!(default_branch(&repo, None), "trunk");
    assert_eq!(RepoRefs::collect(&Repo::open(&repo).unwrap()).default_branch(&repo, None), "trunk");
    let view = policy(&f.hub, PolicyInput { repo_path: Some(repo.to_string_lossy().into()), ..Default::default() }).unwrap();
    assert_eq!(view["repository"]["default_branch"], "trunk", "{view}");
}

#[tokio::test]
async fn merged_upstream_but_not_in_primary_is_merged_until_synced() {
    let f = Fixture::new();
    let (repo, other) = with_remote(&f);
    let owner = "merged-worker";
    let created = create(&f.hub, CreateInput {
        repo_path: key(&repo),
        branch: Some("feat/remote".into()),
        owner_session_id: Some(owner.into()),
        ..Default::default()
    }).unwrap();
    let path = PathBuf::from(created["path"].as_str().unwrap());
    write(&path, "src/e.rs", "fn e() {}\n");
    commit_all(&path, "add e");
    // Two commits, so patch ids cannot match the single squash commit.
    write(&path, "src/e.rs", "fn e() { todo!() }\n");
    write(&path, "src/f.rs", "fn f() {}\n");
    commit_all(&path, "extend e, add f");
    sh(&path, &["push", "-q", "-u", "origin", "feat/remote"]);
    assert_eq!(f.worktree(&repo, &path)["lifecycle"], "pushed");

    // The feature lands upstream as a squash; the primary has not pulled.
    sh(&other, &["fetch", "-q", "origin"]);
    sh(&other, &["merge", "-q", "--squash", "origin/feat/remote"]);
    sh(&other, &["commit", "-q", "-m", "squash feat/remote"]);
    sh(&other, &["push", "-q", "origin", "main"]);
    sh(&repo, &["fetch", "-q", "origin"]);
    let scanned = f.scan(&repo);
    let w = f.worktree(&repo, &path);
    assert_eq!(w["lifecycle"], "merged", "{w}");
    assert_eq!(w["merge_evidence"]["source"], "merge_tree");
    assert_eq!(w["primary_synced"], false);
    assert_eq!(w["orphan_attention"], true);
    assert_eq!(w["cleanable"], true);
    assert_eq!(scanned["repositories"][0]["primary"]["unsynced_merged_count"], 1);
    assert_eq!(scanned["repositories"][0]["primary"]["behind_upstream"], 1);
    assert_eq!(scanned["repositories"][0]["counts"]["merged_unsynced"], 1);
    assert!(f.hub.store.document("worktree-ledger").unwrap()["value"]["worktrees"][key(&path)].is_object());

    assert_eq!(w["session_online"], false);
    assert_eq!(w["dirty"], false);
    assert_eq!(w["unpushed_count"], 0);

    let publish = |status, cwd: &Path| {
        let publication = serde_json::from_value(json!({
            "runtime": "dsh", "boot_id": "merged-worktree-test",
            "sessions": [{"session_id": "runtime-worker", "events": [],
                "dto": {"status": status, "cwd": key(cwd), "execution_cwd": key(&path),
                    "native_thread_id": owner}}]
        })).unwrap();
        f._ctx.runtimes.publish(&f._ctx, publication).unwrap();
    };
    publish("busy", &path);
    let online = f.worktree(&repo, &path);
    assert_eq!(online["lifecycle"], "merged", "{online}");
    assert_eq!(online["session_online"], true);
    assert_eq!(online["dirty"], false);
    assert_eq!(online["cleanable"], false);
    publish("idle", &repo);

    write(&path, "dirty", "local edits");
    let dirty = f.worktree(&repo, &path);
    assert_eq!(dirty["lifecycle"], "merged", "{dirty}");
    assert_eq!(dirty["session_online"], false);
    assert_eq!(dirty["dirty"], true);
    assert_eq!(dirty["cleanable"], false);
    commit_all(&path, "unpushed change");
    let unpushed = f.worktree(&repo, &path);
    assert_eq!(unpushed["dirty"], false);
    assert_eq!(unpushed["unpushed_count"], 1, "{unpushed}");
    assert_eq!(unpushed["cleanable"], false);
    sh(&path, &["reset", "--hard", "origin/feat/remote"]);

    let synced = sync_primary(&f.hub, SyncInput { repo_path: repo.to_string_lossy().into(), source_ref: None }).unwrap();
    assert_eq!(synced["synced"], true, "{synced}");
    assert_eq!(synced["reason"], "fast_forwarded");
    let w = f.worktree(&repo, &path);
    assert_eq!(w["lifecycle"], "synced", "{w}");
    assert_eq!(w["cleanable"], true);
}

#[tokio::test]
async fn primary_sync_never_touches_dirty_files_it_would_overwrite() {
    let f = Fixture::new();
    let (repo, other) = with_remote(&f);
    write(&other, "apps/palmx-products/README.md", "products v2\n");
    write(&other, "server/api.rs", "fn api() {}\n");
    commit_all(&other, "upstream change");
    sh(&other, &["push", "-q", "origin", "main"]);
    let before = head(&repo);

    // A dirty file the fast-forward would overwrite: refuse, change nothing.
    write(&repo, "apps/palmx-products/README.md", "local edit\n");
    let refused = sync_primary(&f.hub, SyncInput { repo_path: repo.to_string_lossy().into(), source_ref: None }).unwrap();
    assert_eq!(refused["synced"], false, "{refused}");
    assert_eq!(refused["reason"], "dirty_conflict");
    assert_eq!(refused["conflicting_dirty_files"], json!(["apps/palmx-products/README.md"]));
    assert_eq!(head(&repo), before);
    assert_eq!(std::fs::read_to_string(repo.join("apps/palmx-products/README.md")).unwrap(), "local edit\n");

    // On another branch the primary is never moved either.
    sh(&repo, &["checkout", "-q", "--", "apps/palmx-products/README.md"]);
    sh(&repo, &["switch", "-q", "-c", "side"]);
    let drifted = sync_primary(&f.hub, SyncInput { repo_path: repo.to_string_lossy().into(), source_ref: None }).unwrap();
    assert_eq!(drifted["reason"], "branch_drifted", "{drifted}");
    assert_eq!(drifted["primary"]["branch_drifted"], true);
    assert_eq!(head(&repo), before);
    sh(&repo, &["switch", "-q", "main"]);

    // Unrelated dirty files stay as they are while the primary fast-forwards.
    write(&repo, "README.md", "local readme edit\n");
    write(&repo, "notes.txt", "scratch\n");
    let synced = sync_primary(&f.hub, SyncInput { repo_path: repo.to_string_lossy().into(), source_ref: None }).unwrap();
    assert_eq!(synced["synced"], true, "{synced}");
    assert_ne!(head(&repo), before);
    assert_eq!(std::fs::read_to_string(repo.join("README.md")).unwrap(), "local readme edit\n");
    assert_eq!(std::fs::read_to_string(repo.join("apps/palmx-products/README.md")).unwrap(), "products v2\n");
    assert_eq!(synced["primary"]["dirty"], true);
    assert_eq!(synced["primary"]["dirty_files"].as_array().unwrap().len(), 2);
}

#[tokio::test]
async fn primary_sync_preserves_ignored_files_and_head() {
    let f = Fixture::new();
    let repo = f.repo("app");
    write(&repo, ".gitignore", "*.local\n");
    commit_all(&repo, "ignore local files");
    let path = f.create(&repo, "feat/track-local");
    write(&path, "settings.local", "incoming\n");
    sh(&path, &["add", "-f", "--", "settings.local"]);
    let target = commit_all(&path, "track settings");
    let before = head(&repo);

    write(&repo, "settings.local", "private\n");
    write(&repo, "unrelated.local", "keep me\n");
    assert_eq!(sh(&repo, &["status", "--porcelain"]), "");
    let sync = || sync_primary(&f.hub, SyncInput {
        repo_path: repo.to_string_lossy().into(),
        source_ref: Some(target.clone()),
    }).unwrap();
    let refused = sync();
    assert_eq!(refused["synced"], false, "{refused}");
    assert_eq!(head(&repo), before);
    assert_eq!(std::fs::read(repo.join("settings.local")).unwrap().as_slice(), b"private\n");
    assert_eq!(sh(&repo, &["status", "--porcelain"]), "");

    std::fs::remove_file(repo.join("settings.local")).unwrap();
    let synced = sync();
    assert_eq!(synced["synced"], true, "{synced}");
    assert_eq!(head(&repo), target);
    assert_eq!(std::fs::read(repo.join("settings.local")).unwrap().as_slice(), b"incoming\n");
    assert_eq!(std::fs::read(repo.join("unrelated.local")).unwrap().as_slice(), b"keep me\n");
}

#[tokio::test]
async fn temporary_worktrees_are_flagged_and_pruned_once_deleted() {
    assert!(is_ephemeral(Path::new("/tmp/x/wt"), &[PathBuf::from("/tmp")]));
    assert!(!is_ephemeral(Path::new("/Users/me/.local/share/kode/worktrees/a"), &[PathBuf::from("/tmp"), PathBuf::from("/private/tmp")]));
    let f = Fixture::new();
    let repo = f.repo("app");
    let tmp = normal(&std::env::temp_dir()).join(format!("kode-wt-test-{}", uuid::Uuid::new_v4().simple()));
    sh(&repo, &["worktree", "add", "-q", "-b", "scratch", tmp.to_str().unwrap()]);
    let w = f.worktree(&repo, &tmp);
    assert_eq!(w["is_ephemeral_tmp"], true, "{w}");
    assert_eq!(w["is_kode_managed"], false, "a foreign worktree outside the managed root");

    // A managed worktree keeps its owner and task in the ledger after its
    // directory is deleted behind git's back.
    let managed = create(&f.hub, CreateInput { repo_path: repo.to_string_lossy().into(), branch: Some("feat/gone".into()), owner_session_id: Some("owner-1".into()), task_id: Some("task-7".into()), ..Default::default() }).unwrap();
    let managed = PathBuf::from(managed["path"].as_str().unwrap());
    let managed_key = key(&managed);
    assert_eq!(f.worktree(&repo, &managed)["lock_reason"], "kode:owner-1");
    std::fs::remove_dir_all(&tmp).unwrap();
    std::fs::remove_dir_all(&managed).unwrap();
    let scanned = f.scan(&repo);
    let rows = scanned["repositories"][0]["worktrees"].as_array().unwrap();
    let gone = rows.iter().find(|w| w["path"] == managed_key.as_str()).unwrap();
    assert_eq!(gone["prunable"], true, "{gone}");
    assert_eq!(gone["owner_session_id"], "owner-1");
    assert_eq!(gone["task_id"], "task-7");
    assert_eq!(gone["base_branch"], "main");
    assert_eq!(scanned["repositories"][0]["counts"]["prunable"], 2);

    let pass = maintain(&f.hub, now()).unwrap();
    assert_eq!(pass["pruned"].as_array().unwrap().len(), 2, "{pass}");
    let scanned = f.scan(&repo);
    assert_eq!(scanned["repositories"][0]["worktrees"].as_array().unwrap().len(), 1, "only the primary is left");
    assert!(f.hub.store.document("worktree-ledger").unwrap()["value"]["worktrees"].get(&managed_key).is_none());
}

#[tokio::test]
async fn ttl_cleanup_reclaims_only_settled_offline_worktrees() {
    let f = Fixture::new();
    let repo = f.repo("app");
    let clean = f.create(&repo, "feat/clean");
    let synced = f.create(&repo, "feat/synced");
    write(&synced, "src/s.rs", "fn s() {}\n");
    commit_all(&synced, "add s");
    sh(&repo, &["merge", "-q", "--ff-only", "feat/synced"]);
    let dirty = f.create(&repo, "feat/dirty");
    write(&dirty, "wip.txt", "unsaved work\n");
    let active = f.create(&repo, "feat/active");
    write(&active, "src/t.rs", "fn t() {}\n");
    commit_all(&active, "add t");
    // A registration without a current cwd does not pin a checkout.
    let owner = "worker-live";
    f.hub.store.register(crate::messaging::model::RegisterRequest { session_id: owner.into(), title: "Worker".into(), runtime: "kode".into(), owner_token: None }).unwrap();
    let owned = create(&f.hub, CreateInput { repo_path: repo.to_string_lossy().into(), branch: Some("feat/owned".into()), owner_session_id: Some(owner.into()), ..Default::default() }).unwrap();
    let owned = PathBuf::from(owned["path"].as_str().unwrap());
    assert_eq!(f.worktree(&repo, &owned)["session_online"], false);
    assert_eq!(f.worktree(&repo, &owned)["locked"], true);

    let early = maintain(&f.hub, now()).unwrap();
    assert!(early["removed"].as_array().unwrap().is_empty(), "nothing is older than the TTL yet: {early}");
    let later = now() + 73 * 3_600_000;
    let pass = maintain(&f.hub, later).unwrap();
    let mut removed: Vec<String> = pass["removed"].as_array().unwrap().iter().map(|r| r["path"].as_str().unwrap().to_owned()).collect();
    removed.sort();
    let mut expected = vec![key(&clean), key(&synced), key(&owned)];
    expected.sort();
    assert_eq!(removed, expected, "{pass}");
    assert!(dirty.exists() && active.exists() && !owned.exists());
    assert_eq!(sh(&dirty, &["status", "--porcelain"]), "?? wip.txt");

    assert!(dirty.exists() && active.exists());
}

#[tokio::test]
async fn explicit_cleanup_preserves_ignored_files_but_auto_cleanup_reclaims_them() {
    let f = Fixture::new();
    let repo = f.repo("app");
    write(&repo, ".gitignore", "private/\n");
    commit_all(&repo, "ignore local artifacts");
    let path = f.create(&repo, "feat/ignored");
    let empty = f.create(&repo, "feat/empty");
    write(&path, "private/nested/notes.txt", "keep me\n");
    let before = head(&path);
    assert_eq!(sh(&path, &["status", "--porcelain"]), "");
    // An explicit, unconfirmed cleanup is still conservative.
    let result = cleanup(&f.hub, CleanupInput {
        worktree_path: Some(key(&path)),
        ..Default::default()
    }).unwrap();
    assert_eq!(result["skipped"][0]["reason"], "ignored_files", "{result}");
    assert_eq!(head(&path), before);
    assert_eq!(sh(&repo, &["rev-parse", "refs/heads/feat/ignored"]), before);
    assert_eq!(std::fs::read(path.join("private/nested/notes.txt")).unwrap().as_slice(), b"keep me\n");

    // The automatic pass may discard ignored files once the TTL has elapsed;
    // unclaimed worktrees keep that grace period.
    let later = now() + 73 * 3_600_000;
    let pass = maintain(&f.hub, later).unwrap();
    let mut removed: Vec<String> = pass["removed"].as_array().unwrap().iter().map(|r| r["path"].as_str().unwrap().to_owned()).collect();
    removed.sort();
    let mut expected = vec![key(&empty), key(&path)];
    expected.sort();
    assert_eq!(removed, expected, "{pass}");
    assert!(!empty.exists() && !path.exists());
}

fn mark_owner_state(f: &Fixture, owner: &str, state: &str) {
    let document = f.hub.store.document(crate::messaging::session_lifecycle::DOCUMENT).unwrap();
    f.hub.store.save_document(
        crate::messaging::session_lifecycle::DOCUMENT,
        document["revision"].as_u64().unwrap(),
        json!({"version":1,"sessions":{owner:{"state":state,"state_changed_at":1}}}),
    ).unwrap();
}

#[tokio::test]
async fn active_alias_is_not_finished_by_an_old_task() {
    let f = Fixture::new();
    let updated = now();
    let task = serde_json::from_value(json!({
        "id":"task", "bot":"bot_test", "kind":"task", "title":"task", "detail":"",
        "status":"done", "reason":"", "payload":null, "session_uuid":"native-child",
        "nudged":0, "last_activity":updated, "created":updated, "updated":updated, "closed":updated,
    })).unwrap();
    f.hub.ext.store.save_task(&task).unwrap();
    let index = f.hub.store.document("session-index").unwrap();
    f.hub.store.save_document("session-index", index["revision"].as_u64().unwrap(),
        json!({"native_sessions":[{"dsh_session_id":"dsh-child","session_id":"native-child"}]})).unwrap();
    assert!(!finished_owners(&f.hub).contains("dsh-child"));

    let key = crate::messaging::session_lifecycle::DOCUMENT;
    let document = f.hub.store.document(key).unwrap();
    f.hub.store.save_document(key, document["revision"].as_u64().unwrap(),
        json!({"version":1,"sessions":{"dsh-child":{"state":"active","reactivated_at":updated}}})).unwrap();
    let finished = finished_owners(&f.hub);
    assert!(!finished.contains("native-child"));
    assert!(!finished.contains("dsh-child"));
}

#[tokio::test]
async fn finished_owner_skips_ttl_even_with_build_artifacts() {
    let f = Fixture::new();
    let repo = f.repo("app");
    write(&repo, ".gitignore", "target/\n");
    commit_all(&repo, "ignore build artifacts");
    let owner = "worker-done";
    let created = create(&f.hub, CreateInput {
        repo_path: repo.to_string_lossy().into(),
        branch: Some("feat/build".into()),
        owner_session_id: Some(owner.into()),
        ..Default::default()
    }).unwrap();
    let owned = PathBuf::from(created["path"].as_str().unwrap());
    write(&owned, "target/debug/kode", "binary\n");
    assert_eq!(sh(&owned, &["status", "--porcelain"]), "", "target/ is ignored, not dirty");
    // An unclaimed checkout in the same pass has no completion signal.
    let unclaimed = f.create(&repo, "feat/unclaimed");
    write(&unclaimed, "target/debug/kode", "binary\n");
    mark_owner_state(&f, owner, "done");
    assert!(maintain(&f.hub, now()).unwrap()["removed"].as_array().unwrap().is_empty());
    assert!(owned.exists());
    mark_owner_state(&f, owner, "archived");

    let early = maintain(&f.hub, now()).unwrap();
    assert_eq!(early["removed"].as_array().unwrap().len(), 1, "{early}");
    assert_eq!(early["removed"][0]["path"], key(&owned).as_str(), "{early}");
    assert!(!owned.exists(), "a settled worktree with a finished owner does not wait 72h");
    assert!(unclaimed.exists(), "unclaimed worktrees keep the TTL grace period");

    let later = maintain(&f.hub, now() + 73 * 3_600_000).unwrap();
    assert_eq!(later["removed"][0]["path"], key(&unclaimed).as_str(), "{later}");
    assert!(!unclaimed.exists());
}

#[tokio::test]
async fn done_owner_is_reclaimed_at_the_cleanup_ttl() {
    let f = Fixture::new();
    let repo = f.repo("app");
    let worktree = create(&f.hub, CreateInput {
        repo_path: repo.to_string_lossy().into(),
        branch: Some("feat/done".into()),
        owner_session_id: Some("worker-done".into()),
        ..Default::default()
    }).unwrap();
    let path = PathBuf::from(worktree["path"].as_str().unwrap());
    let updated = worktree["worktree"]["updated_at"].as_u64().unwrap();
    let ttl = 72 * 3_600_000;
    mark_owner_state(&f, "worker-done", "done");
    assert!(maintain(&f.hub, updated + ttl - 1).unwrap()["removed"].as_array().unwrap().is_empty());
    assert!(path.exists());
    assert_eq!(maintain(&f.hub, updated + ttl).unwrap()["removed"][0]["path"], key(&path));
    assert!(!path.exists());
}

#[tokio::test]
async fn finished_owner_does_not_override_uncommitted_or_unpushed_work() {
    let f = Fixture::new();
    let repo = f.repo("app");
    let owner = "worker-wip";
    let created = create(&f.hub, CreateInput {
        repo_path: repo.to_string_lossy().into(),
        branch: Some("feat/wip".into()),
        owner_session_id: Some(owner.into()),
        ..Default::default()
    }).unwrap();
    let dirty = PathBuf::from(created["path"].as_str().unwrap());
    write(&dirty, "wip.txt", "unsaved\n");
    let unpushed = f.create(&repo, "feat/unpushed");
    write(&unpushed, "src/u.rs", "fn u() {}\n");
    commit_all(&unpushed, "add u");
    assert_eq!(f.worktree(&repo, &unpushed)["lifecycle"], "active");
    mark_owner_state(&f, owner, "archived");

    let pass = maintain(&f.hub, now() + 73 * 3_600_000).unwrap();
    assert!(pass["removed"].as_array().unwrap().is_empty(), "{pass}");
    assert!(dirty.exists() && unpushed.exists());
    assert_eq!(sh(&dirty, &["status", "--porcelain"]), "?? wip.txt");
    // Explicit confirm_discard remains the only way to throw away real work.
    let discarded = cleanup(&f.hub, CleanupInput {
        worktree_path: Some(key(&dirty)), confirm_discard: true, ..Default::default()
    }).unwrap();
    assert_eq!(discarded["removed"][0]["path"], key(&dirty).as_str(), "{discarded}");
}

#[tokio::test]
async fn discard_ignored_removes_settled_worktrees_and_keeps_unfinished_work() {
    let f = Fixture::new();
    let repo = f.repo("app");
    write(&repo, ".gitignore", "node_modules/\n");
    commit_all(&repo, "ignore dependencies");
    let ignored = f.create(&repo, "feat/ignored");
    let unfinished = f.create(&repo, "feat/wip");
    write(&ignored, "node_modules/pkg/index.js", "dependency\n");
    write(&unfinished, "wip.txt", "unsaved\n");
    let plain = cleanup(&f.hub, CleanupInput::default()).unwrap();
    let skipped: Vec<&str> = plain["skipped"].as_array().unwrap().iter().map(|s| s["path"].as_str().unwrap()).collect();
    assert_eq!(skipped, vec![key(&ignored).as_str()], "{plain}");
    assert_eq!(plain["skipped"][0]["reason"], "ignored_files", "{plain}");

    // Another tool's lock still holds; only `confirm_discard` overrides it.
    sh(&repo, &["worktree", "lock", "--reason", "tool:x", &key(&ignored)]);
    let locked = cleanup(&f.hub, CleanupInput { discard_ignored: true, ..Default::default() }).unwrap();
    assert_eq!(locked["skipped"][0]["reason"], "locked", "{locked}");
    sh(&repo, &["worktree", "unlock", &key(&ignored)]);

    let forced = cleanup(&f.hub, CleanupInput { discard_ignored: true, ..Default::default() }).unwrap();
    assert_eq!(forced["removed"].as_array().unwrap().len(), 1, "{forced}");
    assert_eq!(forced["removed"][0]["path"], key(&ignored).as_str(), "{forced}");
    assert_eq!(forced["removed"][0]["branch_deleted"], false, "cleanup retains the branch: {forced}");
    assert!(forced["skipped"].as_array().unwrap().is_empty(), "{forced}");
    assert!(!ignored.exists());
    assert_eq!(std::fs::read_to_string(unfinished.join("wip.txt")).unwrap(), "unsaved\n");
    assert!(resolve(&repo, "refs/heads/feat/wip").is_some());
}

#[tokio::test]
async fn cleanup_discards_only_one_named_confirmed_worktree() {
    let f = Fixture::new();
    let repo = f.repo("app");
    let dirty = f.create(&repo, "feat/wip");
    write(&dirty, "wip.txt", "unsaved\n");
    let named = Some(dirty.to_string_lossy().into_owned());
    let refused = cleanup(&f.hub, CleanupInput { worktree_path: named.clone(), ..Default::default() }).unwrap();
    assert_eq!(refused["skipped"][0]["reason"], "dirty", "{refused}");
    let all = cleanup(&f.hub, CleanupInput::default()).unwrap();
    assert!(all["removed"].as_array().unwrap().is_empty(), "{all}");
    assert!(cleanup(&f.hub, CleanupInput { confirm_discard: true, ..Default::default() }).is_err());
    let pruned = cleanup(&f.hub, CleanupInput { prune_only: true, ..Default::default() }).unwrap();
    assert!(pruned["removed"].as_array().unwrap().is_empty());
    assert!(dirty.exists());

    let discarded = cleanup(&f.hub, CleanupInput { worktree_path: named, confirm_discard: true, ..Default::default() }).unwrap();
    assert_eq!(discarded["removed"][0]["branch_deleted"], false, "unmerged work keeps its branch: {discarded}");
    assert!(!dirty.exists());
    assert!(resolve(&repo, "refs/heads/feat/wip").is_some());
    let primary = cleanup(&f.hub, CleanupInput { worktree_path: Some(repo.to_string_lossy().into()), confirm_discard: true, ..Default::default() }).unwrap();
    assert_eq!(primary["skipped"][0]["reason"], "primary");
}

#[tokio::test]
async fn policy_records_mr_state_and_expected_primary_branch() {
    let f = Fixture::new();
    let repo = f.repo("app");
    let path = f.create(&repo, "feat/mr");
    write(&path, "src/m.rs", "fn m() {}\n");
    commit_all(&path, "add m");
    let opened = policy(&f.hub, PolicyInput { worktree_path: Some(path.to_string_lossy().into()), mr: Some(MrInput { iid: Some(json!(42)), url: "https://git.example.com/app/-/merge_requests/42".into(), state: Some("open".into()) }), ..Default::default() }).unwrap();
    assert_eq!(opened["worktree"]["lifecycle"], "mr_open", "{opened}");
    assert_eq!(opened["worktree"]["mr"]["iid"], "42");
    assert_eq!(sh(&path, &["config", "--worktree", "--get", "kode.mrUrl"]), "https://git.example.com/app/-/merge_requests/42");

    let merged = policy(&f.hub, PolicyInput { worktree_path: Some(path.to_string_lossy().into()), merge_policy: Some("mr_only".into()), mr: Some(MrInput { iid: None, url: "https://git.example.com/app/-/merge_requests/42".into(), state: Some("merged".into()) }), ..Default::default() }).unwrap();
    let w = &merged["worktree"];
    assert!(w["merge_evidence"].is_null(), "{w}");
    assert_eq!(w["cleanable"], false, "MR status alone cannot certify the local HEAD");
    assert_eq!(w["merge_policy"], "mr_only");
    assert_eq!(w["orphan_attention"], false, "mr_only worktrees wait for their MR");
    assert_eq!(w["mr"]["iid"], "42", "an update without iid keeps the known one");
    assert!(policy(&f.hub, PolicyInput { worktree_path: Some(path.to_string_lossy().into()), merge_policy: Some("yolo".into()), ..Default::default() }).is_err());

    sh(&repo, &["branch", "develop"]);
    let repo_policy = policy(&f.hub, PolicyInput { repo_path: Some(repo.to_string_lossy().into()), expected_primary_branch: Some("develop".into()), ..Default::default() }).unwrap();
    assert_eq!(repo_policy["repository"]["expected_branch"], "develop", "{repo_policy}");
    assert_eq!(repo_policy["repository"]["default_branch"], "main");
    assert_eq!(repo_policy["repository"]["primary"]["branch_drifted"], true);
}

#[tokio::test]
async fn idle_reminders_fire_once_per_state_and_respect_mr_only() {
    let f = Fixture::new();
    let repo = f.repo("app");
    let path = f.create(&repo, "feat/remind");
    let sibling = f.create(&repo, "feat/sibling");
    let trace = GitTraceGuard::start(normal(f.dir.path()));
    assert!(idle_reminder(&f.hub, &path).is_none(), "nothing to merge back yet");
    assert_eq!(count_subcommand(&trace.take(), "status"), 2);
    assert!(ledger(&f)["worktrees"][key(&sibling)].is_object());
    assert!(idle_reminder(&f.hub, &repo).is_none(), "the primary checkout is never reminded");
    write(&path, "src/r.rs", "fn r() {}\n");
    commit_all(&path, "add r");
    std::fs::create_dir_all(path.join("src/deep")).unwrap();
    let (_, text) = idle_reminder(&f.hub, &path.join("src/deep")).expect("work ahead of the base");
    assert!(text.contains("多 1 个提交") && text.contains("feat/remind"), "{text}");
    assert!(idle_reminder(&f.hub, &path).is_none(), "the same state is reminded once");
    write(&path, "src/r2.rs", "fn r2() {}\n");
    commit_all(&path, "add r2");
    assert!(idle_reminder(&f.hub, &path).is_some(), "a new head is a new state");
    policy(&f.hub, PolicyInput { worktree_path: Some(path.to_string_lossy().into()), merge_policy: Some("mr_only".into()), ..Default::default() }).unwrap();
    write(&path, "src/r3.rs", "fn r3() {}\n");
    commit_all(&path, "add r3");
    assert!(idle_reminder(&f.hub, &path).is_none(), "mr_only worktrees are not nudged");
}

#[tokio::test]
async fn scans_find_foreign_worktrees_and_filter_by_session() {
    let f = Fixture::new();
    let repo = f.repo("app");
    let sibling = f.path("app-maestro");
    sh(&repo, &["worktree", "add", "-q", "-b", "maestro/x", sibling.to_str().unwrap()]);
    let owned = create(&f.hub, CreateInput { repo_path: repo.to_string_lossy().into(), branch: Some("feat/owned".into()), owner_session_id: Some("sess-9".into()), ..Default::default() }).unwrap();
    // Repositories are found through workspace directories, deduplicated by
    // their common git dir whichever checkout names them.
    let catalog = json!({"version":2,"tables":{"workspaces":{
        "a":{"path":repo,"title":"app","sessionIds":[]},
        "b":{"path":sibling,"title":"maestro","sessionIds":[]}
    }},"global":{"initialized":true,"workspaceIds":["a","b"],"archivedSessionIds":[],"pinnedSessionIds":[]}});
    f.hub.store.save_document("workspaces", 0, catalog).unwrap();
    let all = scan(&f.hub, &ScanQuery::default()).unwrap();
    let repos = all["repositories"].as_array().unwrap();
    assert_eq!(repos.len(), 1, "{all}");
    assert_eq!(repos[0]["counts"]["total"], 3);
    assert_eq!(repos[0]["worktrees"][0]["is_primary"], true);
    assert_eq!(all["settings"]["worktree_cleanup_ttl_hours"], 72);
    assert!(all["effective_root_dir"].as_str().unwrap().ends_with("managed"));
    let mine = scan(&f.hub, &ScanQuery { repo: None, session_id: Some("sess-9".into()) }).unwrap();
    let rows = mine["repositories"][0]["worktrees"].as_array().unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["path"], owned["path"]);
    assert_eq!(rows[0]["lock_reason"], "kode:sess-9");
}

#[tokio::test]
async fn root_dir_expands_home_and_defaults_outside_temp() {
    let home = dirs::home_dir().unwrap();
    let mut settings = integrations::Settings::default();
    let default = effective_root_dir(&settings);
    assert!(default.starts_with(&home) || cfg!(windows), "{}", default.display());
    assert!(!is_ephemeral(&default, &temp_roots()));
    settings.worktree_root_dir = "~/custom/trees".into();
    assert_eq!(effective_root_dir(&settings), home.join("custom/trees"));
    settings.worktree_root_dir = "/srv/trees".into();
    assert_eq!(effective_root_dir(&settings), PathBuf::from("/srv/trees"));
}

#[tokio::test]
async fn parallel_multi_repo_scan_preserves_order_and_lifecycles() {
    let f = Fixture::new();
    let alpha = f.repo("alpha");
    let beta = f.repo("beta");

    let alpha_clean = f.create(&alpha, "feat/clean");
    let alpha_ahead = f.create(&alpha, "feat/ahead");
    write(&alpha_ahead, "src/ahead.rs", "pub fn ahead() {}\n");
    commit_all(&alpha_ahead, "feat: ahead commit");

    let alpha_squashed = f.create(&alpha, "feat/squashed");
    write(&alpha_squashed, "src/sq.rs", "pub fn sq() -> i32 { 7 }\n");
    commit_all(&alpha_squashed, "feat: sq 1");
    write(&alpha_squashed, "src/sq.rs", "pub fn sq() -> i32 { 42 }\n");
    commit_all(&alpha_squashed, "feat: sq 2");
    write(&alpha, "src/sq.rs", "pub fn sq() -> i32 { 42 }\n");
    commit_all(&alpha, "feat: squash-merged sq");
    write(&alpha, "src/sq.rs", "pub fn sq() -> i32 { 99 }\n");
    commit_all(&alpha, "chore: follow-up edit touching sq.rs");

    let beta_wt = f.create(&beta, "feat/beta-one");
    write(&beta_wt, "src/b.rs", "pub fn b() {}\n");
    commit_all(&beta_wt, "feat: beta work");

    let catalog = json!({"version":2,"tables":{"workspaces":{
        "w1":{"path":alpha,"title":"alpha","sessionIds":[]},
        "w2":{"path":beta,"title":"beta","sessionIds":[]},
        "w3":{"path":alpha_ahead,"title":"alpha linked checkout","sessionIds":[]}
    }},"global":{"initialized":true,"workspaceIds":["w1","w2","w3"],"archivedSessionIds":[],"pinnedSessionIds":[]}});
    f.hub.store.save_document("workspaces", 0, catalog).unwrap();

    let result = scan(&f.hub, &ScanQuery::default()).unwrap();
    let repos = result["repositories"].as_array().unwrap();
    assert_eq!(repos.len(), 2, "{result}");
    assert_eq!(repos[0]["primary_path"], key(&alpha));
    assert_eq!(repos[1]["primary_path"], key(&beta));

    let alpha_wts = repos[0]["worktrees"].as_array().unwrap();
    assert_eq!(alpha_wts.len(), 4);
    assert_eq!(alpha_wts[0]["is_primary"], true);
    let by_path: HashMap<&str, &Value> = alpha_wts.iter().map(|w| (w["path"].as_str().unwrap(), w)).collect();
    assert_eq!(by_path[key(&alpha_clean).as_str()]["lifecycle"], "clean");
    assert_eq!(by_path[key(&alpha_ahead).as_str()]["lifecycle"], "active");
    assert_eq!(by_path[key(&alpha_ahead).as_str()]["ahead_of_base"], 1);
    assert_eq!(by_path[key(&alpha_squashed).as_str()]["lifecycle"], "synced");
    assert_eq!(by_path[key(&alpha_squashed).as_str()]["merge_evidence"]["source"], "merge_tree");

    let beta_wts = repos[1]["worktrees"].as_array().unwrap();
    assert_eq!(beta_wts.len(), 2);
    assert_eq!(beta_wts[1]["path"], key(&beta_wt));
    assert_eq!(beta_wts[1]["lifecycle"], "active");
}

// ---- lifecycle governance (docs/arch/worktree-lifecycle.md) ----------------

fn ledger(f: &Fixture) -> Value {
    f.hub.store.document("worktree-ledger").unwrap()["value"].clone()
}

#[tokio::test]
async fn failed_creation_rolls_back_checkout_branch_row_and_request() {
    let f = Fixture::new();
    let repo = f.repo("app");
    creation::FAIL_AFTER_ADD.set(true);
    let failed = create(&f.hub, CreateInput { repo_path: repo.to_string_lossy().into(), branch: Some("feat/broken".into()), request_id: Some("req-broken".into()), purpose: Some("Broken".into()), ..Default::default() });
    assert!(failed.is_err(), "the injected failure must surface: {failed:?}");
    assert!(resolve(&repo, "refs/heads/feat/broken").is_none(), "the new branch was rolled back");
    assert_eq!(sh(&repo, &["worktree", "list", "--porcelain"]).lines().filter(|l| l.starts_with("worktree ")).count(), 1);
    let value = ledger(&f);
    assert!(value["worktrees"].as_object().unwrap().is_empty(), "{value}");
    assert!(value["requests"].get("req-broken").is_none(), "{value}");
    let entries: Vec<_> = std::fs::read_dir(f.path("managed/app")).unwrap().flatten().collect();
    assert!(entries.is_empty(), "no half-created checkout left behind: {entries:?}");

    // The same request id can now create the worktree from scratch.
    let created = create(&f.hub, CreateInput { repo_path: repo.to_string_lossy().into(), branch: Some("feat/broken".into()), request_id: Some("req-broken".into()), purpose: Some("Broken".into()), ..Default::default() }).unwrap();
    let path = PathBuf::from(created["path"].as_str().unwrap());
    let id = sh(&path, &["config", "--worktree", "--get", "kode.instanceId"]);
    assert_eq!(id.len(), 36);
    assert_eq!(ledger(&f)["requests"]["req-broken"]["instance_id"], id.as_str());
    let w = f.worktree(&repo, &path);
    assert_eq!(w["instance_id"], id.as_str());
    assert_eq!(w["source"], Value::Null);
    assert_eq!(w["removal"], Value::Null);
    let again = create(&f.hub, CreateInput { repo_path: repo.to_string_lossy().into(), branch: Some("feat/other".into()), request_id: Some("req-broken".into()), ..Default::default() }).unwrap();
    assert_eq!(again["path"], created["path"], "idempotent retry returns the same checkout");

    // A reused path does not inherit the old row's identity.
    std::fs::remove_dir_all(&path).unwrap();
    sh(&repo, &["worktree", "prune"]);
    sh(&repo, &["worktree", "add", "-q", "-b", "feat/reused", path.to_str().unwrap()]);
    let mut stale = row(&ledger(&f), &key(&path)).unwrap();
    stale.meta.task_id = Some("old-task".into());
    stale.meta.instance_id = Some(id.clone());
    update_ledger(&f.hub, |value| put_row(value, &key(&path), &stale)).unwrap();
    let w = f.worktree(&repo, &path);
    assert_eq!(w["is_kode_managed"], false, "{}", w);
    assert_eq!(w["instance_id"], Value::Null);
    assert_eq!(w["task_id"], Value::Null);
    assert!(ledger(&f)["worktrees"].get(key(&path)).is_none(), "the stale row is dropped");
    // The stale request record must not resolve to the new checkout.
    let retried = create(&f.hub, CreateInput { repo_path: repo.to_string_lossy().into(), branch: Some("feat/after-reuse".into()), request_id: Some("req-broken".into()), ..Default::default() }).unwrap();
    assert_ne!(retried["path"], created["path"]);
}

#[tokio::test]
async fn leftover_creation_intent_is_rolled_back_by_maintain() {
    let f = Fixture::new();
    let repo = f.repo("app");
    let scratch = f.path("managed/app/leftover");
    sh(&repo, &["worktree", "add", "-q", "-b", "feat/leftover", scratch.to_str().unwrap()]);
    let path_key = key(&scratch);
    update_ledger(&f.hub, |value| {
        put_row(value, &path_key, &Row {
            meta: Meta { instance_id: Some(uuid::Uuid::new_v4().to_string()), ..Default::default() },
            common_dir: Some(key(&repo.join(".git"))),
            primary_path: Some(key(&repo)),
            branch: Some("feat/leftover".into()),
            state: Some("creating".into()),
            branch_created: Some(true),
            ..Default::default()
        });
    }).unwrap();
    let pass = maintain(&f.hub, now()).unwrap();
    assert_eq!(pass["recovered"]["attempted"], json!([path_key]), "{pass}");
    assert!(!scratch.exists(), "the crashed creation's checkout is gone");
    assert!(resolve(&repo, "refs/heads/feat/leftover").is_none());
    assert!(ledger(&f)["worktrees"].get(path_key).is_none());
}

#[tokio::test]
async fn rename_aside_crash_recovers_without_touching_a_reused_checkout() {
    let f = Fixture::new();
    let repo = f.repo("app");
    let path = f.create(&repo, "feat/aside");
    let path_key = key(&path);
    let old_gitdir = std::fs::read_to_string(path.join(".git")).unwrap();
    removal::FAIL_AFTER_RENAME.set(true);
    let interrupted = cleanup(&f.hub, CleanupInput { worktree_path: Some(path_key.clone()), ..Default::default() }).unwrap();
    assert!(interrupted["skipped"][0]["reason"].as_str().unwrap().starts_with("removal_failed"), "{interrupted}");
    let intent = ledger(&f)["removals"][&path_key].clone();
    let trash = PathBuf::from(intent["trash_path"].as_str().unwrap());
    assert!(trash.is_dir(), "the checkout was moved aside: {intent}");
    assert!(!path.exists());
    assert_eq!(intent["failure"].is_object(), true);
    let w = f.worktree(&repo, &path);
    assert_eq!(w["removal"]["failed"], true, "{w}");
    assert_eq!(w["removal"]["trash_path"], intent["trash_path"]);

    // Someone recreates a different checkout at the very same path.
    sh(&repo, &["worktree", "prune"]);
    sh(&repo, &["worktree", "add", "-q", "-b", "feat/new-owner", path.to_str().unwrap()]);
    let new_gitdir = std::fs::read_to_string(path.join(".git")).unwrap();
    // Git reuses the same admin dir for the same path: identity, not gitdir,
    // is what proves this is a different checkout.
    assert_eq!(old_gitdir, new_gitdir);
    assert!(!run(&path, &["config", "--worktree", "--get", "kode.instanceId"]).unwrap().ok());
    let pass = maintain(&f.hub, now()).unwrap();
    assert_eq!(pass["removal_finished"].as_array().unwrap().len(), 1, "{pass}");
    assert!(!trash.exists(), "only the recorded trash is deleted");
    assert!(path.is_dir(), "the new checkout is untouched");
    assert_eq!(sh(&path, &["branch", "--show-current"]), "feat/new-owner");
    assert!(ledger(&f)["removals"].get(&path_key).is_none());
    assert!(resolve(&repo, "refs/heads/feat/aside").is_some(), "no branch deletion once the path is reused");
    assert_eq!(f.worktree(&repo, &path)["removal"], Value::Null);
}

#[tokio::test]
async fn materialize_copies_ignored_files_and_links_shared_directories() {
    let f = Fixture::new();
    let repo = f.repo("app");
    write(&repo, ".gitignore", ".env\nnode_modules\n.cache\nhuge.local\n");
    write(&repo, ".worktreeinclude", "# comment\n.env\nREADME.md\nmissing.local\n*.log\n!keep\n../escape\n");
    write(&repo, ".kode/worktree.json", r#"{"shared_directories":["node_modules",".cache","README.md","missing_dir"]}"#);
    commit_all(&repo, "materialize config");
    write(&repo, ".env", "TOKEN=local\n");
    std::fs::create_dir_all(repo.join("node_modules/pkg")).unwrap();
    write(&repo, "node_modules/pkg/index.js", "dependency\n");
    std::fs::create_dir_all(repo.join(".cache")).unwrap();
    write(&repo, ".cache/data.bin", "cached\n");

    let created = create(&f.hub, CreateInput { repo_path: repo.to_string_lossy().into(), branch: Some("feat/materialize".into()), ..Default::default() }).unwrap();
    let path = PathBuf::from(created["path"].as_str().unwrap());
    let report = &created["materialize"];
    assert_eq!(report["copied"], json!([".env"]), "{report}");
    assert_eq!(report["linked"], json!(["node_modules", ".cache"]), "{report}");
    let skipped: Vec<(&str, &str)> = report["skipped"].as_array().unwrap().iter().map(|s| (s["path"].as_str().unwrap(), s["reason"].as_str().unwrap())).collect();
    assert!(skipped.contains(&("README.md", "not_ignored")), "tracked files are never copied: {report}");
    assert!(skipped.contains(&("missing.local", "missing")));
    assert!(skipped.contains(&("*.log", "glob_or_negation")));
    assert!(skipped.contains(&("!keep", "glob_or_negation")));
    assert!(skipped.contains(&("../escape", "unsafe_path")));
    assert!(skipped.contains(&("missing_dir", "missing_or_not_directory")));
    assert_eq!(std::fs::read_to_string(path.join(".env")).unwrap(), "TOKEN=local\n");
    assert!(!std::fs::symlink_metadata(path.join(".env")).unwrap().file_type().is_symlink());
    assert!(std::fs::symlink_metadata(path.join("node_modules")).unwrap().file_type().is_symlink());
    assert_eq!(std::fs::read_link(path.join(".cache")).unwrap(), repo.join(".cache"));
    assert_eq!(std::fs::read_to_string(path.join("node_modules/pkg/index.js")).unwrap(), "dependency\n");
    assert_eq!(sh(&path, &["status", "--porcelain"]), "", "materialized ignored paths keep the checkout clean");
    assert_eq!(f.worktree(&repo, &path)["cleanable"], true);
}

#[tokio::test]
async fn materialize_budget_skips_oversized_entries() {
    let f = Fixture::new();
    let repo = f.repo("app");
    write(&repo, ".gitignore", "huge.local\n");
    write(&repo, ".worktreeinclude", "huge.local\n");
    commit_all(&repo, "materialize budget config");
    let file = std::fs::File::create(repo.join("huge.local")).unwrap();
    file.set_len(2 * 1024 * 1024 * 1024 + 1).unwrap();
    drop(file);
    assert!(materialize::measure(&repo.join("huge.local"), u64::MAX, 1).is_some());
    assert!(materialize::measure(&repo, u64::MAX, 1).is_none(), "entry budget counts directories too");

    let created = create(&f.hub, CreateInput { repo_path: repo.to_string_lossy().into(), branch: Some("feat/budget".into()), ..Default::default() }).unwrap();
    let path = PathBuf::from(created["path"].as_str().unwrap());
    assert_eq!(created["materialize"]["skipped"][0]["path"], "huge.local", "{}", created["materialize"]);
    assert_eq!(created["materialize"]["skipped"][0]["reason"], "budget");
    assert!(!path.join("huge.local").exists());
}

#[tokio::test]
async fn lineage_guards_cleanup_and_cascades_children_first() {
    let f = Fixture::new();
    let repo = f.repo("app");
    let parent = f.create(&repo, "feat/parent");
    let child = create(&f.hub, CreateInput { repo_path: repo.to_string_lossy().into(), branch: Some("feat/child".into()), parent_path: Some(parent.to_string_lossy().into()), source: Some("mcp".into()), ..Default::default() }).unwrap();
    let child = PathBuf::from(child["path"].as_str().unwrap());
    let grandchild = create(&f.hub, CreateInput { repo_path: repo.to_string_lossy().into(), branch: Some("feat/grandchild".into()), parent_path: Some(child.to_string_lossy().into()), ..Default::default() }).unwrap();
    let grandchild = PathBuf::from(grandchild["path"].as_str().unwrap());
    assert_eq!(f.worktree(&repo, &parent)["children"], json!([key(&child)]));
    assert_eq!(f.worktree(&repo, &child)["children"], json!([key(&grandchild)]));
    assert_eq!(f.worktree(&repo, &child)["source"], "mcp");
    assert_eq!(f.worktree(&repo, &child)["parent_path"], key(&parent));
    let parent_id = f.worktree(&repo, &parent)["instance_id"].as_str().unwrap().to_owned();
    assert_eq!(f.worktree(&repo, &child)["parent_instance_id"], parent_id.as_str());

    // A parent with descendants is never reclaimed by the automatic pass.
    let pass = maintain(&f.hub, now()).unwrap();
    assert!(pass["removed"].as_array().unwrap().is_empty(), "{pass}");
    let refused = cleanup(&f.hub, CleanupInput { worktree_path: Some(key(&parent)), ..Default::default() }).unwrap();
    assert_eq!(refused["skipped"][0]["reason"], "has_children", "{refused}");

    let cascaded = cleanup(&f.hub, CleanupInput { worktree_path: Some(key(&parent)), include_descendants: true, ..Default::default() }).unwrap();
    let order: Vec<String> = cascaded["removed"].as_array().unwrap().iter().map(|r| r["path"].as_str().unwrap().to_owned()).collect();
    assert_eq!(order, vec![key(&grandchild), key(&child), key(&parent)], "{cascaded}");
    assert!(!parent.exists() && !child.exists() && !grandchild.exists());
}

#[tokio::test]
async fn broken_lineage_is_not_grouped_and_does_not_block_cleanup() {
    let f = Fixture::new();
    let repo = f.repo("app");
    let parent = f.create(&repo, "feat/parent");
    let child = create(&f.hub, CreateInput { repo_path: repo.to_string_lossy().into(), branch: Some("feat/child".into()), parent_path: Some(parent.to_string_lossy().into()), ..Default::default() }).unwrap();
    let child = PathBuf::from(child["path"].as_str().unwrap());
    // The parent path was reused: the stored parent id no longer matches.
    let mut meta = read_config(&child, true);
    meta.parent_instance_id = Some(uuid::Uuid::new_v4().to_string());
    write_config(&child, &meta).unwrap();
    let mut stored = row(&ledger(&f), &key(&child)).unwrap();
    stored.meta = meta;
    update_ledger(&f.hub, |value| put_row(value, &key(&child), &stored)).unwrap();
    assert_eq!(f.worktree(&repo, &parent)["children"], json!([]));
    assert_eq!(f.worktree(&repo, &child)["parent_path"], key(&parent));
    let removed = cleanup(&f.hub, CleanupInput { worktree_path: Some(key(&parent)), ..Default::default() }).unwrap();
    assert_eq!(removed["removed"][0]["path"], key(&parent).as_str(), "{removed}");
    assert!(child.exists(), "a broken link never cascades");
}

#[tokio::test]
async fn set_records_checkpoints_and_adopt_manages_foreign_worktrees() {
    let f = Fixture::new();
    let repo = f.repo("app");
    let foreign = f.path("foreign");
    sh(&repo, &["worktree", "add", "-q", "-b", "feat/foreign", foreign.to_str().unwrap()]);
    assert_eq!(f.worktree(&repo, &foreign)["is_kode_managed"], false);
    let adopted = adopt(&f.hub, AdoptInput { worktree_path: foreign.to_string_lossy().into(), purpose: Some("Review".into()), merge_policy: Some("mr_only".into()) }).unwrap();
    assert!(adopt(&f.hub, AdoptInput { worktree_path: foreign.to_string_lossy().into(), ..Default::default() }).is_err());
    let w = &adopted["worktree"];
    assert_eq!(w["is_kode_managed"], true);
    assert_eq!(w["source"], "adopted");
    assert_eq!(w["preserve_branch"], true);
    assert_eq!(w["parent_path"], key(&repo));
    assert_eq!(w["merge_policy"], "mr_only");
    assert_eq!(w["instance_id"].as_str().unwrap().len(), 36);

    let set_result = set(&f.hub, SetInput { worktree_path: foreign.to_string_lossy().into(), comment: Some("reviewed auth flow".into()), status: Some("in_review".into()), parent_path: None }).unwrap();
    assert_eq!(set_result["worktree"]["comment"], "reviewed auth flow");
    assert_eq!(set_result["worktree"]["status"], "in_review");
    assert_eq!(sh(&foreign, &["config", "--worktree", "--get", "kode.status"]), "in_review");
    assert!(set(&f.hub, SetInput { worktree_path: foreign.to_string_lossy().into(), comment: None, status: Some("yolo".into()), parent_path: None }).is_err());
    assert!(set(&f.hub, SetInput { worktree_path: foreign.to_string_lossy().into(), comment: Some("x\n".repeat(501)), status: None, parent_path: None }).is_err());
    // Only supplied fields change.
    let status_only = set(&f.hub, SetInput { worktree_path: foreign.to_string_lossy().into(), comment: None, status: Some("done".into()), parent_path: None }).unwrap();
    assert_eq!(status_only["worktree"]["comment"], "reviewed auth flow");
    let cleared = set(&f.hub, SetInput { worktree_path: foreign.to_string_lossy().into(), comment: None, status: None, parent_path: Some(Value::Null) }).unwrap();
    assert_eq!(cleared["worktree"]["parent_path"], Value::Null);

    // Adopted branches are never deleted by cleanup.
    let removed = cleanup(&f.hub, CleanupInput { worktree_path: Some(key(&foreign)), ..Default::default() }).unwrap();
    assert_eq!(removed["removed"][0]["branch_deleted"], false, "{removed}");
    assert!(resolve(&repo, "refs/heads/feat/foreign").is_some());
}

// ---- ratchet: only the bridge (or a whitelisted offline fallback) touches Git's worktree lifecycle

/// Direct `git worktree add|remove|prune` outside the bridge would bypass the
/// intent table and identity checks. See §8 of the lifecycle design.
#[test]
fn git_worktree_commands_only_live_in_the_bridge() {
    const ALLOW: &[&str] = &[
        "crates/kode-bridge/src/messaging/worktrees.rs",
        "crates/kode-bridge/src/messaging/worktrees/",
        // Offline fallbacks for DSH and SpecOps when no bridge is available.
        "integrations/dsh/src/worktree-local.js",
        "apps/specops/src/domain/worktree-local.ts",
    ];
    fn forbidden(line: &str) -> bool {
        let text = line.to_ascii_lowercase();
        for verb in ["add", "remove", "prune"] {
            if text.contains(&format!("worktree {verb}")) {
                return true;
            }
            if (text.contains("\"worktree\"") || text.contains("'worktree'"))
                && (text.contains(&format!("\"{verb}\"")) || text.contains(&format!("'{verb}'")))
            {
                return true; // ['worktree', 'add', ...] argument arrays
            }
        }
        false
    }
    fn excluded(relative: &str) -> bool {
        let parts: Vec<&str> = relative.split('/').collect();
        let name = parts.last().unwrap_or(&"");
        if ALLOW.iter().any(|allowed| relative.starts_with(allowed)) {
            return true;
        }
        if ["target", "node_modules", "dist", "public", "build", ".git", "test", "tests", "__tests__"].iter().any(|dir| parts.contains(dir)) {
            return true;
        }
        name.ends_with("_tests.rs") || name.contains(".test.") || name.contains(".spec.") || name.starts_with("fixture-")
    }
    fn walk(dir: &Path, root: &Path, offenders: &mut Vec<String>) {
        let Ok(entries) = std::fs::read_dir(dir) else { return };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                walk(&path, root, offenders);
                continue;
            }
            let relative = path.strip_prefix(root).unwrap_or(&path).to_string_lossy().replace('\\', "/");
            if !matches!(path.extension().and_then(|e| e.to_str()), Some("rs" | "ts" | "js" | "svelte")) || excluded(&relative) {
                continue;
            }
            let Ok(text) = std::fs::read_to_string(&path) else { continue };
            for (number, line) in text.lines().enumerate() {
                if forbidden(line) {
                    offenders.push(format!("{}:{}: {}", relative, number + 1, line.trim().chars().take(160).collect::<String>()));
                }
            }
        }
    }
    let root = normal(&Path::new(env!("CARGO_MANIFEST_DIR")).join("../.."));
    let mut offenders = vec![];
    for part in ["crates", "apps", "integrations"] {
        walk(&root.join(part), &root, &mut offenders);
    }
    assert!(offenders.is_empty(), "git worktree lifecycle commands outside the bridge:\n{}", offenders.join("\n"));
}

#[tokio::test]
async fn registered_managed_workspaces_are_folded_under_their_primary_project() {
    let f = Fixture::new();
    let repo = f.repo("app");
    let path = f.create(&repo, "feat/registered");
    let foreign = f.path("foreign");
    sh(&repo, &["worktree", "add", "-q", "-b", "feat/foreign", foreign.to_str().unwrap()]);
    let catalog = json!({"version":2,"tables":{"workspaces":{
        "root":{"path":repo,"title":"app","sessionIds":[]},
        "wt":{"path":path,"title":"registered worktree","sessionIds":[]},
        "foreign":{"path":foreign,"title":"external","sessionIds":[]}
    }},"global":{"initialized":true,"workspaceIds":["root","wt","foreign"],"archivedSessionIds":[],"pinnedSessionIds":[]}});
    f.hub.store.save_document("workspaces", 0, catalog).unwrap();
    let folded = fold_workspaces_once(&f.hub).unwrap();
    assert_eq!(folded["folded"].as_array().unwrap().len(), 2, "{folded}");

    assert_eq!(folded["folded"][0]["parent"], "root");
    let index = f.hub.store.document("session-index").unwrap();
    assert_eq!(index["value"]["worktreeParents"]["wt"], "root");
    assert_eq!(index["value"]["worktreeParents"]["foreign"], "root");
    assert_eq!(fold_workspaces_once(&f.hub).unwrap()["already_done"], true);
    assert_eq!(ledger(&f)["migrations"]["worktree_workspaces"], true);
}

struct GitTraceGuard(PathBuf);
impl GitTraceGuard {
    fn start(root: PathBuf) -> Self {
        GIT_TRACE.lock().unwrap_or_else(|p| p.into_inner()).insert(root.clone(), Vec::new());
        Self(root)
    }
    fn take(&self) -> Vec<Vec<String>> {
        GIT_TRACE
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get_mut(&self.0)
            .map(std::mem::take)
            .unwrap_or_default()
    }
}
impl Drop for GitTraceGuard {
    fn drop(&mut self) {
        GIT_TRACE.lock().unwrap_or_else(|p| p.into_inner()).remove(&self.0);
    }
}

fn count_subcommand(cmds: &[Vec<String>], subcommand: &str) -> usize {
    cmds.iter().filter(|args| args.first().map(String::as_str) == Some(subcommand)).count()
}

// A concurrent test clearing the process-wide memo between two measurements
// would turn an expected hit into a spurious miss.
static GRAPH_MEASUREMENT: parking_lot::Mutex<()> = parking_lot::Mutex::new(());

#[tokio::test]
async fn scan_batches_candidates_metadata_and_graph_by_store_and_oid() {
    let _guard = GRAPH_MEASUREMENT.lock();
    let f = Fixture::new();
    let repo = f.repo("scale");
    sh(&repo, &["config", "extensions.worktreeConfig", "true"]);
    sh(&repo, &["config", "--local", "kode.ownerSession", "never-inherit"]);
    let mut roots = json!({"0":{"path":repo}});
    for i in 1..=10 {
        let path = f.path(&format!("checkout-{i}"));
        sh(&repo, &["worktree", "add", "--detach", "-q", path.to_str().unwrap()]);
        sh(&path, &["config", "--worktree", "kode.ownerSession", &format!("owner {i} # \"quoted\"")]);
        roots[i.to_string()] = json!({"path":path});
    }
    f.hub.store.save_document("workspaces", 0, json!({"version":2,"tables":{"workspaces":roots}})).unwrap();
    let trace = GitTraceGuard::start(normal(f.dir.path()));
    let force = || scan_http(&f.hub, &ScanQuery::default(), true).unwrap();
    let result = force();
    let commands = trace.take();
    assert_eq!(result["repositories"].as_array().unwrap().len(), 1);
    let rows = result["repositories"][0]["worktrees"].as_array().unwrap();
    assert_eq!(rows.len(), 11);
    assert!(rows[0]["owner_session_id"].is_null());
    for i in 1..=10 {
        let row = rows.iter().find(|r| r["path"] == roots[i.to_string()]["path"]).unwrap();
        assert_eq!(row["owner_session_id"], format!("owner {i} # \"quoted\""));
    }
    for (cmd, n) in [("rev-parse", 1), ("config", 2), ("worktree", 1), ("for-each-ref", 1), ("cat-file", 1), ("status", 11)] {
        assert_eq!(count_subcommand(&commands, cmd), n, "{commands:?}");
    }
    assert_eq!(commands.len(), 17, "{commands:?}");
    assert!(commands.iter().any(|args| args.iter().any(|s| s == "--git-common-dir")));
    assert!(commands.iter().any(|args| args.iter().any(|s| s.starts_with("--batch-check"))));

    // Every detached checkout has the same new HEAD. Race the first cold
    // computation across workers, then repeat with a forced status refresh.
    let first = f.path("checkout-1");
    write(&first, "unique.txt", &uuid::Uuid::new_v4().to_string());
    let oid = commit_all(&first, "new head");
    for i in 2..=10 {
        sh(&f.path(&format!("checkout-{i}")), &["reset", "--hard", &oid]);
    }
    trace.take();
    for expected in [1, 0] {
        let result = force();
        let commands = trace.take();
        for cmd in ["merge-base", "cherry", "merge-tree"] {
            assert_eq!(count_subcommand(&commands, cmd), expected, "{commands:?}");
        }
        assert_eq!(count_subcommand(&commands, "rev-list"), 2 * expected, "{commands:?}");
        assert_eq!(count_subcommand(&commands, "rev-parse"), 1, "{commands:?}");
        assert_eq!(count_subcommand(&commands, "status"), 11, "{commands:?}");
        for row in &result["repositories"][0]["worktrees"].as_array().unwrap()[1..] {
            assert_eq!(row["ahead_of_base"], 1);
            assert_eq!(row["unpushed_count"], 1);
        }
    }
    sh(&repo, &["update-ref", "refs/remotes/origin/topic", &oid]);
    trace.take();
    let updated = force();
    assert_eq!(updated["repositories"][0]["worktrees"][1]["unpushed_count"], 0);
    assert_eq!(count_subcommand(&trace.take(), "rev-list"), 1);
}

#[cfg(unix)]
#[tokio::test]
async fn expired_views_validate_nested_edits_index_and_missing_watermarks() {
    let f = Fixture::new();
    let repo = f.repo("watermarks");
    let checkout = f.path("linked");
    let other = f.path("other");
    for path in [&checkout, &other] {
        sh(&repo, &["worktree", "add", "--detach", "-q", path.to_str().unwrap()]);
    }
    let trace = GitTraceGuard::start(normal(f.dir.path()));
    let read = |force, expected| {
        trace.take();
        let views = f.hub.worktree_cache.read(&f.hub, Some(&repo), force, None).unwrap();
        let cmds = trace.take();
        assert_eq!(count_subcommand(&cmds, "status"), expected, "{cmds:?}");
        assert_eq!(count_subcommand(&cmds, "worktree"), 1);
        views[0].clone()
    };
    read(false, 3);
    let expire = || f.hub.worktree_cache.expire();
    expire();
    read(false, 0);
    let nested = "apps/palmx-products/README.md";
    write(&checkout, nested, "modified\n");
    expire();
    assert!(read(false, 1).find(&checkout).unwrap().dirty);
    sh(&other, &["rm", "--cached", "-q", "README.md"]);
    expire();
    assert!(read(false, 1).find(&other).unwrap().dirty);
    write(&checkout, nested, "products\n");
    assert!(!read(true, 3).find(&checkout).unwrap().dirty);
    read(true, 3);
    // An invalidation discards all published watermarks for this repo.
    f.hub.worktree_cache.invalidate(&repo);
    read(false, 3);
    // A missing index cannot prove freshness, even on successive reads.
    let admin = PathBuf::from(removal::gitdir(&checkout).unwrap());
    std::fs::remove_file(admin.join("index")).unwrap();
    for _ in 0..2 {
        expire();
        assert!(read(false, 1).find(&checkout).unwrap().dirty);
    }
}

#[tokio::test]
async fn large_checkout_skips_walk_and_cleanup_rechecks_even_a_warm_clean_view() {
    let f = Fixture::new();
    let repo = f.repo("large");
    for i in 0..300 {
        write(&repo, &format!("tracked/{i}.txt"), "initial\n");
    }
    commit_all(&repo, "large index");
    let checkout = f.create(&repo, "feat/large");
    let trace = GitTraceGuard::start(normal(f.dir.path()));
    let read = || views(&f.hub, Some(&checkout)).unwrap();
    read();
    trace.take();
    f.hub.worktree_cache.expire();
    assert!(!read()[0].find(&checkout).unwrap().dirty);
    assert_eq!(count_subcommand(&trace.take(), "status"), 2, "one status per large tree");
    write(&checkout, "tracked/1.txt", "must survive\n");
    let result = cleanup(&f.hub, CleanupInput {
        worktree_path: Some(key(&checkout)), ..Default::default()
    }).unwrap();
    assert!(result["removed"].as_array().unwrap().is_empty(), "{result}");
    assert_eq!(result["skipped"][0]["reason"], "dirty");
    assert!(count_subcommand(&trace.take(), "status") >= 2);
    assert_eq!(std::fs::read_to_string(checkout.join("tracked/1.txt")).unwrap(), "must survive\n");
}

#[tokio::test]
async fn expired_inventory_defers_idle_repo_but_preserves_explicit_expiry() {
    let f = Fixture::new();
    let repo = f.repo("inactive");
    let checkout = f.create(&repo, "feat/inactive");
    let first = views(&f.hub, None).unwrap();
    assert!(!first[0].find(&checkout).unwrap().dirty);
    // A staged addition makes the change observable without a working-tree stat check.
    write(&checkout, "inventory-expiry.txt", "changed\n");
    sh(&checkout, &["add", "--", "inventory-expiry.txt"]);
    f.hub.worktree_cache.expire();
    let trace = GitTraceGuard::start(normal(f.dir.path()));
    let next = views(&f.hub, None).unwrap();
    assert!(Arc::ptr_eq(&first[0], &next[0]));
    assert!(trace.take().is_empty());
    let fresh = views(&f.hub, Some(&checkout)).unwrap();
    assert!(fresh[0].find(&checkout).unwrap().dirty);
    assert!(count_subcommand(&trace.take(), "status") > 0);
    let publication = serde_json::from_value(json!({
        "runtime":"dsh","boot_id":"worktree-test",
        "sessions":[{"session_id":"working","events":[],"dto":{"status":"busy","cwd":key(&checkout)}}]
    })).unwrap();
    f._ctx.runtimes.publish(&f._ctx, publication).unwrap();
    f.hub.worktree_cache.expire();
    let active = views(&f.hub, None).unwrap();
    assert!(active[0].find(&checkout).unwrap().session_online);
    assert_eq!(count_subcommand(&trace.take(), "worktree"), 1);
}

#[tokio::test]
async fn concurrent_scans_share_views_status_and_config_reads() {
    let f = Fixture::new();
    let repo = f.repo("app");
    let path = f.create(&repo, "feat/scan");
    let trace = GitTraceGuard::start(normal(f.dir.path()));
    let ready = std::sync::Barrier::new(6);
    let read = |path: &Path| scan(&f.hub, &ScanQuery { repo: Some(key(path)), session_id: None }).unwrap();
    let results = std::thread::scope(|scope| {
        (0..6).map(|_| scope.spawn(|| {
            ready.wait();
            read(&repo)
        })).collect::<Vec<_>>().into_iter().map(|worker| worker.join().unwrap()).collect::<Vec<_>>()
    });
    assert!(results.iter().all(|result| result == &results[0]));
    let commands = trace.take();
    assert_eq!(commands.iter().filter(|args| args.starts_with(&["worktree".into(), "list".into()])).count(), 1, "{commands:?}");
    assert_eq!(count_subcommand(&commands, "status"), 2, "{commands:?}");
    assert_eq!(count_subcommand(&commands, "config"), 2, "{commands:?}");
    assert_eq!(commands.iter().filter(|args| args.starts_with(&["config".into(), "--worktree".into(), "--get-regexp".into()])).count(), 0, "{commands:?}");

    assert_eq!(read(&path), results[0]);
    assert_eq!(count_subcommand(&trace.take(), "status"), 0, "a second view reuses checkout status");

    bind_owner(&f.hub, &path, "new-owner").unwrap();
    let _ = trace.take();
    let updated = read(&repo);
    assert_eq!(updated["repositories"][0]["worktrees"][1]["owner_session_id"], "new-owner");
    assert_eq!(count_subcommand(&trace.take(), "status"), 2);
}

#[tokio::test]
async fn worktree_scan_cache_expires_after_external_add_and_remove() {
    let f = Fixture::new();
    let repo = f.repo("app");
    let external = f.path("external");
    let scan = || views(&f.hub, Some(&repo)).unwrap();
    assert!(VIEW_TTL >= Duration::from_secs(120));

    let before_add = scan();
    assert!(before_add[0].find(&external).is_none());
    sh(&repo, &["worktree", "add", "--detach", "-q", external.to_str().unwrap()]);
    assert!(Arc::ptr_eq(&before_add[0], &scan()[0]), "external add should wait for the TTL");
    f.hub.worktree_cache.expire();
    let stale = scan_http(&f.hub, &ScanQuery { repo: Some(key(&repo)), session_id: None }, false).unwrap();
    assert_eq!(stale["repositories"][0]["worktrees"].as_array().unwrap().len(), 1);
    let after_add = scan();
    assert!(after_add[0].find(&external).is_some());

    sh(&repo, &["worktree", "remove", external.to_str().unwrap()]);
    assert!(Arc::ptr_eq(&after_add[0], &scan()[0]), "external remove should wait for the TTL");
    scan_http(&f.hub, &ScanQuery { repo: Some(key(&repo)), session_id: None }, true).unwrap();
    assert!(scan()[0].find(&external).is_none());
}

#[tokio::test]
async fn global_inventory_rechecks_only_mutated_repository() {
    let f = Fixture::new();
    let a = f.repo("alpha");
    let b = f.repo("beta");
    let checkout = f.create(&a, "feat/a");
    f.create(&b, "feat/b");
    let trace = GitTraceGuard::start(normal(f.dir.path()));
    let global = || scan_http(&f.hub, &ScanQuery::default(), false).unwrap();
    let first = global();
    let cold = trace.take().len();
    assert_eq!(first["repositories"].as_array().unwrap().len(), 2);
    for _ in 0..20 {
        assert_eq!(global(), first);
    }
    let warm = trace.take();
    eprintln!("inventory Git subprocesses: cold={cold}, 20 warm reads={}", warm.len());
    assert!(warm.is_empty());
    bind_owner(&f.hub, &checkout, "new-owner").unwrap();
    trace.take();
    assert_ne!(global(), first);
    assert_eq!(count_subcommand(&trace.take(), "status"), 2);
    write(&checkout, "new.txt", "dirty");
    let row = scan_http(&f.hub, &ScanQuery { repo: Some(key(&checkout)), session_id: None }, true).unwrap();
    assert_eq!(row["repositories"][0]["worktrees"][1]["dirty"], true);
    assert_eq!(count_subcommand(&trace.take(), "status"), 2);
    assert!(global()["repositories"].as_array().unwrap().contains(&row["repositories"][0]));
    assert!(trace.take().is_empty());
}

/// Run with `--ignored --nocapture` under `time`, then repeat with
/// KODE_BENCH_EXPIRE=1 to simulate polling just beyond the old 2s TTL.
#[tokio::test]
#[ignore = "manual performance comparison: creates 63 real checkouts"]
async fn inventory_polling_63_checkouts() {
    let f = Fixture::new();
    let repo = f.repo("scale");
    for i in 1..63 {
        let path = f.path(&format!("checkout-{i}"));
        sh(&repo, &["worktree", "add", "--detach", "-q", path.to_str().unwrap()]);
    }
    let trace = GitTraceGuard::start(normal(f.dir.path()));
    let query = ScanQuery { repo: Some(key(&repo)), session_id: None };
    let expire = std::env::var_os("KODE_BENCH_EXPIRE").is_some();
    let started = Instant::now();
    for i in 0..10 {
        if expire && i > 0 {
            f.hub.worktree_cache.expire();
        }
        let result = scan(&f.hub, &query).unwrap();
        assert_eq!(result["repositories"][0]["worktrees"].as_array().unwrap().len(), 63);
    }
    let commands = trace.take();
    eprintln!("expire={expire}, elapsed={:?}, Git subprocesses={}", started.elapsed(), commands.len());
    assert_eq!(count_subcommand(&commands, "status"), if expire && !cfg!(unix) { 630 } else { 63 });
    assert_eq!(count_subcommand(&commands, "worktree"), if expire { 10 } else { 1 });
}

#[cfg(unix)]
#[tokio::test]
#[ignore = "isolated forced and incremental scan benchmark with 63 checkouts"]
async fn inventory_refresh_63_checkouts() {
    let f = Fixture::new();
    let repo = f.repo("scale");
    sh(&repo, &["config", "extensions.worktreeConfig", "true"]);
    let mut roots = json!({"0":{"path":repo}});
    for i in 1..63 {
        let path = f.path(&format!("linked-{i}"));
        sh(&repo, &["worktree", "add", "--detach", "-q", path.to_str().unwrap()]);
        sh(&path, &["config", "--worktree", "kode.instanceId", &format!("id-{i}")]);
        roots[i.to_string()] = json!({"path":path});
    }
    f.hub.store.save_document("workspaces", 0, json!({"version":2,"tables":{"workspaces":roots}})).unwrap();
    let trace = GitTraceGuard::start(normal(f.dir.path()));
    let measure = |label, force, expected| {
        let started = Instant::now();
        // Explicitly request the repo: global polling defers idle checkouts.
        let views = f.hub.worktree_cache.read(&f.hub, Some(&repo), force, None).unwrap();
        let elapsed = started.elapsed();
        let cmds = trace.take();
        assert_eq!(views.len(), 1);
        assert_eq!(views[0].worktrees.len(), 63);
        eprintln!("{label}: {elapsed:?}, git={}, status={}, config={}, common-dir={}",
            cmds.len(), count_subcommand(&cmds, "status"), count_subcommand(&cmds, "config"), count_subcommand(&cmds, "rev-parse"));
        assert_eq!(count_subcommand(&cmds, "status"), expected);
        assert_eq!(cmds.len(), expected + 6);
        elapsed
    };
    measure("cold", false, 63);
    let mut full = vec![];
    let mut incremental = vec![];
    for i in 0..5 {
        full.push(measure("force", true, 63));
        write(&f.path("linked-42"), "apps/palmx-products/README.md", &format!("edited {i}\n"));
        f.hub.worktree_cache.expire();
        incremental.push(measure("one edit", false, 1));
        f.hub.worktree_cache.expire();
        measure("unchanged", false, 0);
    }
    full.sort_unstable();
    incremental.sort_unstable();
    let (full, incremental) = (full[2], incremental[2]);
    eprintln!("medians: full={full:?}, incremental={incremental:?}");
    assert!(incremental * 2 < full, "full={full:?}, incremental={incremental:?}");
}

#[tokio::test]
async fn stale_core_worktree_keeps_linked_checkout_usable_for_management() {
    let f = Fixture::new();
    let seed = f.repo("seed");
    let store = f.path("git-store.git");
    let linked = f.path("rebase");
    sh(&seed, &["clone", "-q", "--bare", ".", store.to_str().unwrap()]);
    sh(&store, &["worktree", "add", "-q", "-b", "rebase", linked.to_str().unwrap()]);
    sh(&store, &["config", "core.bare", "false"]);
    let missing = f.path("gone/cache/checkout");
    sh(&store, &["config", "core.worktree", missing.to_str().unwrap()]);
    assert!(!git_ok(&store, &["worktree", "list"]));
    let repo = Repo::open(&linked).unwrap();
    assert_eq!(repo.primary_path, store);
    assert_eq!(repo.dir(), linked);
    assert_eq!(head(repo.dir()), head(&seed));
    let scan = f.scan(&store);
    assert_eq!(scan["repositories"][0]["primary_path"], key(&store));
    assert!(scan["repositories"][0]["primary_error"].is_string(), "{scan}");
    let refreshed = f.hub.worktree_cache.read(&f.hub, Some(&store), true, None).unwrap();
    assert_eq!(refreshed[0].repo.primary_path, store);
    assert_eq!(refreshed[0].repo.dir(), linked);
    assert!(refreshed[0].repo.primary_error.is_some());
    let error = sync_primary(&f.hub, SyncInput { repo_path: key(&linked), ..Default::default() }).unwrap_err();
    assert!(error.to_string().contains("cannot sync primary"), "{error}");

    let gone = f.path("gone-worktree");
    sh(&linked, &["worktree", "add", "-q", "--detach", gone.to_str().unwrap()]);
    std::fs::remove_dir_all(&gone).unwrap();
    let result = cleanup(&f.hub, CleanupInput {
        repo_path: Some(key(&store)), prune_only: true, ..Default::default()
    }).unwrap();
    assert_eq!(result["pruned"], json!([gone]), "{result}");
    let input = CreateInput {
        repo_path: key(&linked), branch: Some("feat/from-linked".into()),
        request_id: Some("from-linked".into()), ..Default::default()
    };
    let response = create(&f.hub, input.clone()).unwrap();
    let created = PathBuf::from(response["path"].as_str().unwrap());
    assert!(response["worktree"]["instance_id"].is_string(), "{response}");
    assert_eq!(create(&f.hub, input).unwrap()["path"], key(&created));
    assert!(!has_worktree_config(&linked));
    assert!(read_config(&linked, false).is_empty());
    let global = scan_fresh(&f.hub, &ScanQuery::default()).unwrap();
    assert_eq!(global["repositories"][0]["primary_path"], key(&store), "{global}");
    let result = cleanup(&f.hub, CleanupInput {
        worktree_path: Some(key(&created)), ..Default::default()
    }).unwrap();
    assert_eq!(result["removed"][0]["path"], key(&created), "{result}");
    assert_eq!(result["removed"][0]["branch_deleted"], false, "{result}");
    assert!(!created.exists() && linked.exists() && !missing.exists());
    assert_eq!(sh(&linked, &["config", "core.worktree"]), missing.to_str().unwrap());
}

thread_local! {
    pub(super) static FAIL_PRUNE_AT: std::cell::RefCell<Option<PathBuf>> = const { std::cell::RefCell::new(None) };
}

#[tokio::test]
async fn prune_failure_skips_removal_only_for_the_failed_repository() {
    let f = Fixture::new();
    let alpha = f.repo("alpha");
    let beta = f.repo("beta");
    let kept = f.create(&alpha, "feat/keep");
    let stale = f.create(&alpha, "feat/stale");
    std::fs::remove_dir_all(&stale).unwrap();
    let clean = f.create(&beta, "feat/clean");
    FAIL_PRUNE_AT.with(|path| path.replace(Some(alpha.clone())));
    let check = |result: &Value| {
        let skipped = &result["skipped"];
        assert_eq!(skipped.as_array().unwrap().len(), 1, "{result}");
        assert_eq!(skipped[0]["repo_path"], key(&alpha));
        assert_eq!(skipped[0]["reason"], "prune_failed");
        assert!(skipped[0]["error"].as_str().unwrap().contains("injected"));
        assert!(kept.exists(), "never remove from a failed repository");
    };
    let err = cleanup(&f.hub, CleanupInput { repo_path: Some(key(&alpha)), ..Default::default() }).unwrap_err();
    assert!(err.to_string().contains("injected"), "{err}");
    check(&cleanup(&f.hub, CleanupInput { prune_only: true, ..Default::default() }).unwrap());
    let cleaned = cleanup(&f.hub, CleanupInput::default()).unwrap();
    check(&cleaned);
    assert_eq!(cleaned["removed"][0]["path"], key(&clean));
    let gone = f.create(&beta, "feat/gone");
    std::fs::remove_dir_all(&gone).unwrap();
    let pass = maintain(&f.hub, now() + 73 * 3_600_000).unwrap();
    check(&pass);
    assert_eq!(pass["pruned"], json!([gone]));
}

#[tokio::test]
async fn global_cleanup_and_maintenance_report_broken_repo_and_continue() {
    let f = Fixture::new();
    let broken = f.repo("alpha");
    let healthy = f.repo("beta");
    let clean = f.create(&healthy, "feat/clean");
    write(&broken, ".git/config", "[invalid\n");
    f.hub.store.save_document("workspaces", 0, json!({
        "version":2, "tables":{"workspaces":{"a":{"path":broken},"b":{"path":healthy}}}
    })).unwrap();
    let check = |result: &Value| {
        let skipped = result["skipped"].as_array().unwrap();
        assert_eq!(skipped.len(), 1, "{result}");
        assert_eq!(skipped[0]["repo_path"], key(&broken), "{result}");
        assert_eq!(skipped[0]["path"], key(&broken));
        assert!(skipped[0]["error"].as_str().unwrap().contains("config"), "{result}");
    };
    let err = cleanup(&f.hub, CleanupInput { repo_path: Some(key(&broken)), ..Default::default() }).unwrap_err();
    assert!(err.to_string().contains("config"), "{err}");
    let gone = f.create(&healthy, "feat/prune");
    std::fs::remove_dir_all(&gone).unwrap();
    let pruned = cleanup(&f.hub, CleanupInput { prune_only: true, ..Default::default() }).unwrap();
    check(&pruned);
    assert_eq!(pruned["pruned"], json!([gone]));
    let cleaned = cleanup(&f.hub, CleanupInput::default()).unwrap();
    check(&cleaned);
    assert_eq!(cleaned["removed"][0]["path"], key(&clean));
    let stale = f.create(&healthy, "feat/auto");
    std::fs::remove_dir_all(&stale).unwrap();
    let pass = maintain(&f.hub, now()).unwrap();
    check(&pass);
    assert_eq!(pass["pruned"], json!([stale]));
}

#[tokio::test]
async fn cleanup_prunes_using_fresh_worktree_state_and_invalidates_scan_cache() {
    let f = Fixture::new();
    let repo = f.repo("app");
    let path = f.create(&repo, "feat/prune-cached");
    bind_owner(&f.hub, &path, "offline-owner").unwrap();
    let scan = || views(&f.hub, Some(&repo)).unwrap();
    let cached = scan();
    let checkout = cached[0].find(&path).unwrap();
    assert!(checkout.locked && !checkout.prunable);

    std::fs::remove_dir_all(&path).unwrap();
    assert!(Arc::ptr_eq(&cached[0], &scan()[0]));
    let cleaned = cleanup(&f.hub, CleanupInput {
        repo_path: Some(key(&repo)),
        prune_only: true,
        ..Default::default()
    }).unwrap();
    assert_eq!(cleaned["pruned"], json!([key(&path)]), "{cleaned}");
    assert!(!Arc::ptr_eq(&cached[0], &scan()[0]));
    assert!(scan()[0].find(&path).is_none());
}

#[tokio::test]
async fn sync_uses_fresh_primary_status_and_invalidates_scan_cache_on_fast_forward() {
    let f = Fixture::new();
    let repo = f.repo("app");
    let path = f.create(&repo, "feat/sync-cached");
    write(&path, "README.md", "incoming change\n");
    let target = commit_all(&path, "update readme");
    let scan = || views(&f.hub, Some(&repo)).unwrap();
    let sync = || sync_primary(&f.hub, SyncInput {
        repo_path: key(&repo),
        source_ref: Some(target.clone()),
    }).unwrap();
    let cached = scan();
    assert!(!cached[0].primary.dirty);

    write(&repo, "README.md", "local change\n");
    assert!(Arc::ptr_eq(&cached[0], &scan()[0]));
    let refused = sync();
    assert_eq!(refused["reason"], "dirty_conflict", "{refused}");
    assert_eq!(refused["conflicting_dirty_files"], json!(["README.md"]));
    assert_eq!(head(&repo), cached[0].primary.head);

    sh(&repo, &["checkout", "--", "README.md"]);
    let cached = scan();
    assert_ne!(cached[0].primary.head, target);
    let synced = sync();
    assert_eq!(synced["reason"], "fast_forwarded", "{synced}");
    assert!(!Arc::ptr_eq(&cached[0], &scan()[0]));
    assert_eq!(scan()[0].primary.head, target);
}

#[tokio::test]
async fn concurrent_view_keys_share_graph_counts() {
    let f = Fixture::new();
    let repo = f.repo("app");
    let path = f.create(&repo, "feat/graph");
    write(&path, "committed.txt", "work");
    commit_all(&path, "feature");
    let trace = GitTraceGuard::start(normal(f.dir.path()));
    let ready = std::sync::Barrier::new(2);
    let read = |anchor: &Path| {
        ready.wait();
        scan(&f.hub, &ScanQuery { repo: Some(key(anchor)), session_id: None }).unwrap()
    };
    let (primary, linked) = std::thread::scope(|scope| {
        let primary = scope.spawn(|| read(&repo));
        let linked = scope.spawn(|| read(&path));
        (primary.join().unwrap(), linked.join().unwrap())
    });
    assert_eq!(primary, linked);
    assert_eq!(primary["repositories"][0]["worktrees"][1]["unpushed_count"], 1);
    let commands = trace.take();
    for prefix in [["rev-list", "--count"], ["rev-list", "--left-right"]] {
        assert_eq!(commands.iter().filter(|args| args.iter().map(String::as_str).take(2).eq(prefix)).count(), 1, "{commands:?}");
    }
}

#[tokio::test]
async fn lifecycle_tree_skips_git_and_full_snapshot_uses_fresh_worktree_state() {
    let f = Fixture::new();
    let repo = f.repo("app");
    let path = f.create(&repo, "feat/lifecycle");
    bind_owner(&f.hub, &path, "owner").unwrap();
    f.hub.store.save_document("workspaces", 0, json!({
        "version":2,"tables":{"workspaces":{}},
        "global":{"initialized":true,"workspaceIds":[],"archivedSessionIds":[],"pinnedSessionIds":[]}
    })).unwrap();
    f.hub.store.register(super::super::model::RegisterRequest {
        session_id: "owner".into(), title: "Owner".into(), runtime: "dsh".into(), owner_token: None,
    }).unwrap();
    let clean = scan(&f.hub, &ScanQuery::default()).unwrap();
    assert_eq!(clean["repositories"][0]["worktrees"][1]["dirty"], false);
    write(&path, "scratch.txt", "uncommitted work");

    use super::super::session_lifecycle as lifecycle;
    let trace = GitTraceGuard::start(normal(f.dir.path()));
    let at = crate::now_ms();
    let tree = lifecycle::inventory_tree(&f.hub, at).unwrap();
    let preview = lifecycle::preview(&f.hub, at).unwrap();
    assert!(!preview.sessions.iter().find(|s| s.id == "owner").unwrap().worktree.as_ref().unwrap().dirty);
    assert!(trace.take().is_empty());
    let full = lifecycle::snapshot(&f.hub, at).unwrap();
    assert_eq!(tree, lifecycle::tree(&full.sessions, &full.policy, at));
    assert!(full.sessions.iter().find(|s| s.id == "owner").unwrap().worktree.as_ref().unwrap().dirty);
}

#[tokio::test]
async fn idle_lifecycle_protects_an_unregistered_dsh_worktree() {
    let f = Fixture::new();
    let repo = f.repo("app");
    let path = f.create(&repo, "feat/idle-protection");
    bind_owner(&f.hub, &path, "dsh-worker").unwrap();
    write(&path, "work.txt", "unpushed work");
    commit_all(&path, "work in progress");
    write(&path, "scratch.txt", "uncommitted work");
    f._ctx.runtimes.publish(&f._ctx, serde_json::from_value(json!({
        "runtime": "dsh", "boot_id": "worktree-test",
        "sessions": [{"session_id": "dsh-worker", "events": [],
            "dto": {"status": "idle", "cwd": key(&path), "session_uuid": "separate-native-id"}}]
    })).unwrap()).unwrap();

    use super::super::session_lifecycle as lifecycle;
    let now = crate::now_ms() + 30 * 60 * 1000;
    let snapshot = lifecycle::snapshot(&f.hub, now).unwrap();
    let worker = snapshot.sessions.iter().find(|row| row.native_id == "separate-native-id").unwrap();
    let worktree = worker.worktree.as_ref().unwrap();
    assert!(worktree.dirty && worktree.unpushed);
    let plan = lifecycle::plan(&snapshot.sessions, &lifecycle::Policy::default(), now, lifecycle::Mode::Apply);
    assert!(!plan.actions.iter().any(|action| action.kind == lifecycle::ActionKind::ReleaseProcess), "{plan:?}");
}

#[tokio::test]
async fn merge_verdict_cache_skips_repeat_git_processes_and_respects_all_inputs() {
    let _guard = GRAPH_MEASUREMENT.lock();
    clear_scan_caches();
    assert_eq!(SCAN_CONCURRENCY, 6);
    assert_eq!(DEEP_CONCURRENCY, 2);
    let f = Fixture::new();
    let repo = f.repo("app");
    let path = f.create(&repo, "feat/cached-scan");
    write(&path, "src/cache_test.rs", "pub fn v1() -> i32 { 1 }\n");
    let head_v1 = commit_all(&path, "feat: cache v1");
    let main_v1 = head(&repo);

    // First scan evaluates cherry and merge-tree once.
    let trace = GitTraceGuard::start(normal(f.dir.path()));
    let w1 = f.worktree(&repo, &path);
    let first_cmds = trace.take();
    assert_eq!(w1["lifecycle"], "active", "{w1}");
    assert!(w1["merge_evidence"].is_null());
    assert!(count_subcommand(&first_cmds, "cherry") >= 1, "first scan should run git cherry: {first_cmds:?}");
    assert!(count_subcommand(&first_cmds, "merge-tree") >= 1, "first scan should run git merge-tree: {first_cmds:?}");

    // Second scan with unchanged HEAD and target hits the process cache.
    let w2 = f.worktree(&repo, &path);
    let second_cmds = trace.take();
    assert_eq!(w2["lifecycle"], "active", "{w2}");
    assert!(w2["merge_evidence"].is_null());
    assert_eq!(count_subcommand(&second_cmds, "cherry"), 0, "second scan must not re-run git cherry: {second_cmds:?}");
    assert_eq!(count_subcommand(&second_cmds, "merge-tree"), 0, "second scan must not re-run git merge-tree: {second_cmds:?}");
    assert_eq!(count_subcommand(&second_cmds, "merge-base"), 0, "second scan must not re-run git merge-base: {second_cmds:?}");

    // Advancing target invalidates the cache key and recomputes.
    write(&repo, "docs/move.md", "main moved\n");
    let main_v2 = commit_all(&repo, "chore: move main");
    assert_ne!(main_v1, main_v2);
    let _ = trace.take();
    let w3 = f.worktree(&repo, &path);
    let third_cmds = trace.take();
    assert_eq!(w3["lifecycle"], "active", "{w3}");
    assert!(count_subcommand(&third_cmds, "cherry") >= 1, "target change must recompute cherry: {third_cmds:?}");
    assert!(count_subcommand(&third_cmds, "merge-tree") >= 1, "target change must recompute merge-tree: {third_cmds:?}");

    // Advancing head also invalidates the cache key and recomputes.
    write(&path, "src/cache_test.rs", "pub fn v2() -> i32 { 2 }\n");
    let head_v2 = commit_all(&path, "feat: cache v2");
    assert_ne!(head_v1, head_v2);
    let _ = trace.take();
    let w4 = f.worktree(&repo, &path);
    let fourth_cmds = trace.take();
    assert_eq!(w4["lifecycle"], "active", "{w4}");
    assert!(count_subcommand(&fourth_cmds, "cherry") >= 1, "head change must recompute cherry: {fourth_cmds:?}");
    assert!(count_subcommand(&fourth_cmds, "merge-tree") >= 1, "head change must recompute merge-tree: {fourth_cmds:?}");

    // base_commit == Some(head) skips is_ancestor and must not collide with base_commit = None.
    sh(&repo, &["merge", "-q", "--no-ff", "-m", "merge feat/cached-scan", "feat/cached-scan"]);
    let merged_main = head(&repo);
    let _ = trace.take();
    assert_eq!(merged_into_cached(&repo, &head_v2, &merged_main, Some(&head_v2), None), Some("merge_tree"));
    assert_eq!(merged_into_cached(&repo, &head_v2, &merged_main, None, None), Some("ancestor"));
    let _ = trace.take();
    assert_eq!(merged_into_cached(&repo, &head_v2, &merged_main, Some(&head_v2), None), Some("merge_tree"));
    assert_eq!(merged_into_cached(&repo, &head_v2, &merged_main, None, None), Some("ancestor"));
    let cached_cmds = trace.take();
    assert!(cached_cmds.is_empty(), "cached direct calls must spawn zero git processes: {cached_cmds:?}");

    // Git failures (e.g. broken/missing repo dir) must never be cached as unmerged.
    clear_scan_caches();
    let missing_dir = f.path("does-not-exist");
    assert_eq!(merged_into_cached(&missing_dir, &head_v2, &merged_main, None, None), None);
    assert_eq!(merged_into_cached(&repo, &head_v2, &merged_main, None, None), Some("ancestor"));
}

#[tokio::test]
async fn equal_trees_skip_merge_tree_after_ancestor_and_cherry_miss() {
    let _guard = GRAPH_MEASUREMENT.lock();
    clear_scan_caches();
    let f = Fixture::new();
    let repo = f.repo("app");
    let path = f.create(&repo, "feat/equal-tree-squash");
    write(&path, "src/eq.rs", "pub fn eq() -> i32 { 1 }\n");
    commit_all(&path, "feat: eq step 1");
    write(&path, "src/eq.rs", "pub fn eq() -> i32 { 2 }\n");
    write(&path, "src/eq2.rs", "pub fn eq2() {}\n");
    commit_all(&path, "feat: eq step 2");
    // Squash merge onto main without advancing main further: head^{tree} == main^{tree},
    // while neither ancestry nor git cherry matches the two-commit branch.
    sh(&repo, &["merge", "-q", "--squash", "feat/equal-tree-squash"]);
    sh(&repo, &["commit", "-q", "-m", "squash equal-tree feature"]);

    let trace = GitTraceGuard::start(normal(f.dir.path()));
    let w = f.worktree(&repo, &path);
    let cmds = trace.take();
    assert_eq!(w["merge_evidence"]["source"], "merge_tree", "{w}");
    assert_eq!(w["lifecycle"], "synced", "{w}");
    assert_eq!(w["primary_synced"], true);
    assert_eq!(w["cleanable"], true);
    assert!(count_subcommand(&cmds, "cherry") >= 1, "cherry must still run before tree equality: {cmds:?}");
    assert_eq!(count_subcommand(&cmds, "merge-tree"), 0, "equal trees must skip git merge-tree: {cmds:?}");
}

#[tokio::test]
async fn equal_trees_with_cherry_match_preserve_cherry_evidence() {
    let _guard = GRAPH_MEASUREMENT.lock();
    clear_scan_caches();
    let f = Fixture::new();
    let repo = f.repo("app");
    let path = f.create(&repo, "feat/equal-tree-cherry");
    write(&path, "src/cherry_eq.rs", "pub fn cherry_eq() {}\n");
    let picked = commit_all(&path, "feat: cherry with equal tree");
    // Cherry-pick onto main with a rewritten commit message and no other commits on main,
    // so head != main (not ancestor), head^{tree} == main^{tree}, and git cherry matches.
    sh(&repo, &["cherry-pick", "--no-commit", picked.as_str()]);
    sh(&repo, &["commit", "-q", "-m", "cherry-picked with rewritten sha"]);
    assert_ne!(head(&repo), picked);
    assert!(!is_ancestor(&repo, &picked, &head(&repo)));
    assert_eq!(sh(&repo, &["rev-parse", "HEAD^{tree}"]), sh(&path, &["rev-parse", "HEAD^{tree}"]));

    let trace = GitTraceGuard::start(normal(f.dir.path()));
    let w = f.worktree(&repo, &path);
    let cmds = trace.take();
    assert_eq!(w["merge_evidence"]["source"], "cherry", "{w}");
    assert_eq!(w["lifecycle"], "synced", "{w}");
    assert_eq!(w["cleanable"], true);
    assert_eq!(count_subcommand(&cmds, "merge-tree"), 0, "cherry hit should not spawn merge-tree: {cmds:?}");
}

#[tokio::test]
async fn status_still_counts_untracked_files_as_dirty() {
    let f = Fixture::new();
    let repo = f.repo("app");
    let path = f.create(&repo, "feat/untracked-dirty");
    let clean = f.worktree(&repo, &path);
    assert_eq!(clean["dirty"], false, "{clean}");
    assert_eq!(clean["dirty_count"], 0);
    assert_eq!(clean["cleanable"], true);

    write(&path, "scratch-untracked.txt", "keep me\n");
    write(&path, "untracked_dir/nested.txt", "nested\n");
    let paths = status_paths(&path).unwrap();
    assert!(paths.iter().any(|p| p == "scratch-untracked.txt"), "{paths:?}");
    assert!(paths.iter().any(|p| p == "untracked_dir/"), "{paths:?}");

    let dirty = f.worktree(&repo, &path);
    assert_eq!(dirty["dirty"], true, "{dirty}");
    assert_eq!(dirty["dirty_count"], 2, "{dirty}");
    assert_eq!(dirty["lifecycle"], "active", "{dirty}");
    assert_eq!(dirty["cleanable"], false, "{dirty}");
    assert_eq!(dirty["orphan_attention"], true, "{dirty}");
}

#[tokio::test]
async fn dsh_worktree_cleanup_follows_runtime_activity() {
    let f = Fixture::new();
    let repo = f.repo("app");
    let owner = "dsh-worker";
    let created = create(&f.hub, CreateInput {
        repo_path: key(&repo),
        branch: Some("feat/worker".into()),
        owner_session_id: Some(owner.into()),
        ..Default::default()
    }).unwrap();
    let path = PathBuf::from(created["path"].as_str().unwrap());
    write(&path, "README.md", "synced work\n");
    commit_all(&path, "worker change");
    sh(&repo, &["merge", "-q", "--ff-only", "feat/worker"]);
    f.hub.store.register(crate::messaging::model::RegisterRequest {
        session_id: owner.into(), title: "Worker".into(), runtime: "dsh".into(), owner_token: None,
    }).unwrap();
    let publish = |status, cwd: &Path| {
        let publication = serde_json::from_value(json!({
            "runtime": "dsh", "boot_id": "worktree-test",
            "sessions": [{"session_id": "runtime-worker", "events": [],
                "dto": {"status": status, "cwd": key(cwd), "execution_cwd":key(&path), "native_thread_id": owner}}]
        })).unwrap();
        f._ctx.runtimes.publish(&f._ctx, publication).unwrap();
    };
    let clean = || cleanup(&f.hub, CleanupInput { worktree_path: Some(key(&path)), ..Default::default() }).unwrap();
    let cached = || scan(&f.hub, &ScanQuery { repo: Some(key(&repo)), session_id: Some(owner.into()) })
        .unwrap()["repositories"][0]["worktrees"][0].clone();
    publish("busy", &repo);
    assert_eq!(cached()["session_online"], true);
    publish("idle", &repo);
    assert_eq!(cached()["cleanable"], true, "idle worker no longer occupies its prior execution cwd");
    assert_eq!(cached()["session_online"], false);
    publish("busy", &repo);
    assert_eq!(cached()["cleanable"], false);
    assert_eq!(f.worktree(&repo, &path)["session_online"], true);
    assert_eq!(f.worktree(&repo, &path)["cleanable"], false);
    assert_eq!(clean()["skipped"][0]["reason"], "session_online");
    publish("idle", &path);
    assert_eq!(clean()["skipped"][0]["reason"], "session_online");
    publish("idle", &repo);
    assert_eq!(f.worktree(&repo, &path)["locked"], true);
    assert_eq!(f.worktree(&repo, &path)["session_online"], false);
    assert_eq!(f.worktree(&repo, &path)["cleanable"], true);
    assert_eq!(clean()["removed"][0]["path"], key(&path).as_str());
    assert!(!path.exists());
    assert!(resolve(&repo, "refs/heads/feat/worker").is_some());
}

#[tokio::test]
async fn preview_linked_roots_accepts_only_current_managed_checkouts() {
    let f = Fixture::new();
    let repo = f.repo("app");
    let unrelated = f.repo("unrelated");
    let worktree = f.create(&repo, "feat/preview");
    assert!(preview_linked_roots(&f.hub, &[unrelated.canonicalize().unwrap()]).is_empty());
    assert_eq!(
        preview_linked_roots(&f.hub, &[repo.canonicalize().unwrap()]),
        vec![worktree.clone()]
    );
    sh(&worktree, &["config", "--worktree", "kode.instanceId", "reused"]);
    assert!(preview_linked_roots(&f.hub, &[repo.canonicalize().unwrap()]).is_empty());
}

#[tokio::test]
async fn child_merged_into_separate_base_is_cleanable_without_advancing_main() {
    let f = Fixture::new();
    let repo = f.repo("app");
    let main = head(&repo);
    let base = f.create(&repo, "dev/feature");
    let created = create(&f.hub, CreateInput {
        repo_path: key(&repo), branch: Some("feat/child".into()),
        base_ref: Some("dev/feature".into()), ..Default::default()
    }).unwrap();
    let path = PathBuf::from(created["path"].as_str().unwrap());
    write(&path, "child", "new");
    commit_all(&path, "child");
    sh(&base, &["merge", "--ff-only", "feat/child"]);
    let w = f.worktree(&repo, &path);
    assert_eq!(w["merge_policy"], "sync_primary");
    assert_eq!(w["lifecycle"], "synced", "{w}");
    assert_eq!(w["primary_synced"], false);
    assert_eq!(w["orphan_attention"], false);
    assert_eq!(w["cleanable"], true);
    cleanup(&f.hub, CleanupInput { worktree_path: Some(key(&path)), ..Default::default() }).unwrap();
    assert!(!path.exists());
    assert_eq!(head(&repo), main);
    assert!(sh(&repo, &["status", "--porcelain"]).is_empty());
    assert!(base.join("child").exists());
}

#[tokio::test]
async fn ref_only_main_update_with_conflicting_checkout_blocks_cleanup() {
    let f = Fixture::new();
    let repo = f.repo("app");
    let path = f.create(&repo, "feat/conflict");
    write(&path, "README.md", "incoming");
    let tip = commit_all(&path, "incoming");
    write(&repo, "README.md", "local");
    sh(&repo, &["update-ref", "refs/heads/main", &tip]);
    let w = f.worktree(&repo, &path);
    assert_eq!(w["lifecycle"], "merged_pending_sync", "{w}");
    assert_eq!(w["cleanable"], false);
    let result = cleanup(&f.hub, CleanupInput { worktree_path: Some(key(&path)), ..Default::default() }).unwrap();
    assert!(result.to_string().contains("not_merged:merged_pending_sync"), "{result}");
    assert!(path.exists());
}

#[tokio::test]
async fn github_requires_exact_head_and_reachable_main_merge() {
    let f = Fixture::new();
    let repo = f.repo("app");
    let path = f.create(&repo, "feat/github");
    let start = sh(&repo, &["rev-parse", "HEAD"]);
    for name in ["one", "two"] {
        write(&path, name, name);
        commit_all(&path, name);
    }
    let head = sh(&path, &["rev-parse", "HEAD"]);
    sh(&repo, &["merge", "--squash", "feat/github"]);
    commit_all(&repo, "squash (#42)");
    let merge = sh(&repo, &["rev-parse", "HEAD"]);
    let slug = "fixtures/exact-head";
    sh(&repo, &["remote", "add", "github", &format!("https://github.com/{slug}.git")]);
    let scan = || f.worktree(&repo, &path);
    let seed = |state: &str, base: &str| github::seed(slug, vec![json!({
        "state":state,"number":42,"baseRefName":base,"headRefOid":head,
        "mergeCommit":{"oid":merge},"commits":{"totalCount":2}
    })]);
    github::seed(slug, vec![]);
    assert_eq!(scan()["cleanable"], false, "offline with identical trees");
    for (state, base) in [("OPEN","main"),("CLOSED","main"),("MERGED","dev")] {
        seed(state, base);
        assert_eq!(scan()["cleanable"], false);
    }
    seed("MERGED", "main");
    sh(&repo, &["update-ref","refs/remotes/github/main",&start]);
    assert_eq!(scan()["cleanable"], false);
    sh(&repo, &["update-ref","refs/remotes/github/main",&merge]);
    github::seed(slug, vec![]);
    assert_eq!(scan()["cleanable"], true, "remote squash, offline");
    seed("MERGED", "main");
    let w = scan();
    assert_eq!(w["merge_evidence"],json!({"source":"github_pr_squash","pr_number":42,
        "base_ref":"main","head_ref_oid":head,"merge_commit":merge}),"{w}");
    assert_eq!(w["cleanable"],true);
    write(&path, "dirty", "unsaved");
    assert_eq!(scan()["cleanable"],false);
    commit_all(&path,"new work");
    assert_eq!(scan()["cleanable"],false);
    sh(&path, &["revert","--no-edit","HEAD"]);
    assert_eq!(scan()["cleanable"],true, "the remote tree contains the complete net change");
}

#[tokio::test]
async fn github_rebase_and_merge_commit_survive_offline_fallback() {
    let f = Fixture::new();
    let repo = f.repo("app");
    let path = f.create(&repo,"feat/rebase");
    write(&repo,"other","other");
    commit_all(&repo,"advance main");
    for name in ["one","two"] {
        write(&path,name,name);
        commit_all(&path,name);
    }
    let head = sh(&path,&["rev-parse","HEAD"]);
    sh(&repo,&["cherry-pick","feat/rebase~2..feat/rebase"]);
    let merge = sh(&repo,&["rev-parse","HEAD"]);
    let slug = "fixtures/rebased";
    sh(&repo,&["remote","add","origin",&format!("git@github.com:{slug}.git")]);
    github::seed(slug,vec![json!({"state":"MERGED","number":7,"baseRefName":"main",
        "headRefOid":head,"mergeCommit":{"oid":merge},"commits":{"totalCount":2}})]);
    let w = f.worktree(&repo,&path);
    assert_eq!(w["merge_evidence"]["source"],"github_pr_rebase","{w}");
    assert_eq!(w["cleanable"],true);
    github::seed(slug,vec![]);
    sh(&repo,&["merge","--no-ff","feat/rebase","-m","merge"]);
    let w = f.worktree(&repo,&path);
    assert_eq!(w["merge_evidence"]["source"],"git_ancestor","{w}");
    assert_eq!(w["cleanable"],true);
}

#[tokio::test]
async fn github_dirty_base_and_extra_local_commit_are_never_reclaimed() {
    let f = Fixture::new();
    let repo = f.repo("app");
    let path = f.create(&repo, "feat/combined");
    sh(&repo, &["remote","add","github","https://github.com/fixtures/combined.git"]);
    github::seed("fixtures/combined", vec![]);
    sh(&repo, &["update-ref","refs/remotes/github/main","HEAD"]);
    assert_eq!(f.worktree(&repo,&path)["lifecycle"], "clean");
    write(&path,"local","first");
    let dirty = f.worktree(&repo,&path);
    assert_eq!(dirty["lifecycle"],"active");
    assert!(dirty["merge_evidence"].is_null());
    assert!(dirty["dirty_files"].to_string().contains("local"));
    commit_all(&path,"first");
    write(&path,"second","second");
    commit_all(&path,"second");
    sh(&repo,&["checkout","-qb","dev"]);
    sh(&repo,&["merge","--squash","feat/combined"]);
    write(&repo,"combined","other feature");
    commit_all(&repo,"integrate");
    sh(&repo,&["checkout","-qb","release","main"]);
    sh(&repo,&["merge","--squash","dev"]);
    let merged = commit_all(&repo,"release");
    sh(&repo,&["update-ref","refs/remotes/github/main",&merged]);
    sh(&repo,&["checkout","main"]);
    write(&repo,"README.md","unsaved");
    let w = f.worktree(&repo,&path);
    assert_eq!(w["lifecycle"],"merged_pending_sync","{w}");
    assert_eq!(w["cleanable"],true);
    write(&path,"unpublished","never shipped");
    commit_all(&path,"local only");
    assert_ne!(sh(&repo,&["merge-tree","--write-tree",&merged,"feat/combined"]),sh(&repo,&["rev-parse","release^{tree}"]));
    let w = f.worktree(&repo,&path);
    assert_eq!(w["cleanable"],false,"{w}");
    assert!(w["merge_evidence"].is_null());
}

pub(in crate::messaging) fn create_live_checkout(root: &Path) {
    let repo = root.parent().unwrap().join("source");
    std::fs::create_dir_all(&repo).unwrap();
    sh(&repo, &["init", "-q"]);
    configure(&repo);
    write(&repo, "tracked", "initial");
    commit_all(&repo, "initial");
    sh(&repo, &["worktree", "add", "--detach", "-q", root.join("live").to_str().unwrap()]);
}

#[tokio::test]
async fn maintenance_prunes_dead_links_and_parents_but_preserves_user_files_and_online_shells() {
    let f = Fixture::new();
    let root = f.path("managed");
    let shell = root.join("project/stale");
    let busy = root.join("project/busy");
    let personal = root.join("project/personal");
    std::fs::create_dir_all(&busy).unwrap();
    write(&personal, "notes", "private");
    write(&shell, ".git", &format!("gitdir: {}/.tmp-lost/source/.git/worktrees/stale\n", f.dir.path().display()));
    let mut live = Live::default();
    live.cwds.push(busy.clone());
    let catalog = json!({"version":2,"tables":{"workspaces":{"stale":{"path":shell},"source":{"path":f.path("source")}}},
        "global":{"workspaceIds":["stale","source"]}});
    f.hub.store.save_document("workspaces", 0, catalog).unwrap();
    f.hub.store.save_document("session-index", 0, json!({"worktreeParents":{"stale":"source","gone":"source","source":"gone"},"other":1})).unwrap();
    super::super::workspaces::unregister_missing_worktrees(&f.hub, &root, &[]).unwrap();
    assert_eq!(f.hub.store.document("workspaces").unwrap()["value"]["global"]["workspaceIds"],json!(["source"]));
    assert_eq!(f.hub.store.document("session-index").unwrap()["value"],json!({"worktreeParents":{},"other":1}));
    removal::sweep_shells(&root, &live);
    assert!(!shell.exists());
    assert!(busy.exists() && personal.join("notes").exists());
}

#[tokio::test]
async fn remote_integration_branch_without_local_checkout_can_settle() {
    let f = Fixture::new();
    let repo = f.repo("app");
    let path = f.create(&repo, "feat/remote-only");
    sh(&path, &["config", "--worktree", "kode.baseBranch", "feat/v1.1"]);
    write(&path, "remote-only", "change");
    let tip = commit_all(&path, "feature");
    sh(&repo, &["update-ref", "refs/remotes/origin/feat/v1.1", &tip]);
    let w = f.worktree(&repo, &path);
    assert_eq!(w["base_branch"], "feat/v1.1", "{w}");
    assert_eq!(w["cleanable"], true, "{w}");
    assert_eq!(w["primary_synced"], false);
    assert!(resolve(&repo, "refs/heads/feat/v1.1").is_none());
}

#[tokio::test]
async fn reverted_cherry_pick_is_not_a_tree_proof() {
    let f = Fixture::new();
    let repo = f.repo("app");
    let path = f.create(&repo, "feat/reverted");
    write(&path, "unique", "only in worktree");
    let tip = commit_all(&path, "feature");
    write(&repo, "other", "different history");
    commit_all(&repo, "advance");
    sh(&repo, &["cherry-pick", &tip]);
    sh(&repo, &["revert", "--no-edit", "HEAD"]);
    assert!(sh(&repo, &["cherry", "main", &tip]).starts_with("- "));
    assert_eq!(f.worktree(&repo, &path)["cleanable"], false);
}

/// A worktree-bound child session publishes `cwd` = its linked checkout. Once
/// DSH settles it as cold (`cold_stamp`), no agent process is left, so that
/// durable association must not keep a squash-merged worktree `session_online`.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn settled_cold_dsh_rows_do_not_block_squash_merged_managed_worktrees() {
    fn new_case(f: &Fixture, repo: &Path, branch: &str, status: Option<&str>) -> PathBuf {
        let created = create(&f.hub, CreateInput {
            repo_path: key(repo), branch: Some(branch.into()),
            merge_policy: Some("mr_only".into()), ..Default::default()
        }).unwrap();
        let path = PathBuf::from(created["path"].as_str().unwrap());
        write(&path, &format!("{}.txt", branch.rsplit_once('/').unwrap().1), branch);
        commit_all(&path, "feature");
        if let Some(status) = status {
            set(&f.hub, SetInput {
                worktree_path: key(&path), status: Some(status.into()), ..Default::default()
            }).unwrap();
        }
        path
    }
    let f = Fixture::new();
    let repo = f.repo("app");
    let start = head(&repo);
    let slug = "fixtures/cold-squash";
    sh(&repo, &["remote", "add", "github", &format!("https://github.com/{slug}.git")]);
    let cold_none = new_case(&f, &repo, "feat/cold-none", None);
    let cold_review = new_case(&f, &repo, "feat/cold-review", Some("in_review"));
    let cold_done = new_case(&f, &repo, "feat/cold-done", Some("done"));
    let agent_idle = new_case(&f, &repo, "feat/agent-idle", None);
    let agent_busy = new_case(&f, &repo, "feat/agent-busy", None);
    let cold_dirty = new_case(&f, &repo, "feat/cold-dirty", None);
    let branches = ["feat/cold-none", "feat/cold-review", "feat/cold-done", "feat/agent-idle", "feat/agent-busy", "feat/cold-dirty"];
    // One squash integration commit on the remote default branch holds every
    // branch's unique change; the primary stays behind and dirty, so it cannot
    // be fast-forwarded.
    for branch in branches {
        write(&repo, &format!("{}.txt", branch.rsplit_once('/').unwrap().1), branch);
    }
    commit_all(&repo, "squash all features");
    let merge = head(&repo);
    sh(&repo, &["update-ref", "refs/remotes/github/main", &merge]);
    sh(&repo, &["branch", "--set-upstream-to=github/main", "main"]);
    sh(&repo, &["reset", "-q", "--hard", &start]);
    write(&repo, "README.md", "unsaved primary edit");
    let unmerged = new_case(&f, &repo, "feat/unmerged", Some("done"));
    write(&unmerged, "unpublished", "never shipped");
    commit_all(&unmerged, "local only");
    write(&cold_dirty, "unsaved", "keep me");

    let mut prs = vec![];
    for (number, path) in [&cold_none, &cold_review, &cold_done, &agent_idle, &agent_busy, &cold_dirty].iter().enumerate() {
        prs.push(json!({
            "state": "MERGED", "number": number + 1, "baseRefName": "main",
            "headRefOid": head(path), "mergeCommit": {"oid": merge},
            "commits": {"totalCount": 2}
        }));
    }
    github::seed(slug, prs);

    let cold = |id: &str, cwd: &Path| json!({
        "session_id": id, "events": [],
        "dto": {"status": "idle", "cwd": key(cwd), "cold_stamp": format!("stamp-{id}"), "title": "Idle worker"}
    });
    let publication = serde_json::from_value(json!({
        "runtime": "dsh", "boot_id": "worktree-test",
        "sessions": [
            cold("cold-worker-1", &cold_none),
            cold("cold-worker-2", &cold_review),
            cold("cold-worker-3", &cold_done),
            cold("cold-worker-4", &cold_dirty),
            cold("cold-worker-5", &unmerged),
            {"session_id": "parked-agent", "events": [],
                "dto": {"status": "idle", "cwd": key(&agent_idle), "title": "Parked agent"}},
            {"session_id": "busy-agent", "events": [],
                "dto": {"status": "busy", "cwd": key(&agent_busy), "title": "Busy agent"}}
        ]
    })).unwrap();
    f._ctx.runtimes.publish(&f._ctx, publication).unwrap();
    // Git operations on slower runners can outlast the runtime heartbeat TTL.
    let ctx = f._ctx.clone();
    let heartbeat = tokio::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(1));
        loop {
            interval.tick().await;
            ctx.runtimes.publish(&ctx, crate::runtime::Publication {
                runtime: "dsh".into(),
                boot_id: "worktree-test".into(),
                sessions: vec![],
            }).unwrap();
        }
    });
    let rows = f._ctx.runtimes.published_rows();
    for (session, state) in [("cold-worker-1", "cold"), ("parked-agent", "parked"), ("busy-agent", "live")] {
        let (_, row) = rows.iter().find(|(_, dto)| dto["runtime_session_id"] == session).unwrap();
        assert_eq!(row["liveness"], state);
    }

    let primary = &f.scan(&repo)["repositories"][0]["primary"];
    assert_eq!(primary["dirty"], true, "{primary}");
    assert!(primary["behind_upstream"].as_u64().unwrap_or(0) > 0, "{primary}");
    for (path, status) in [(&cold_none, None), (&cold_review, Some("in_review")), (&cold_done, Some("done"))] {
        let w = f.worktree(&repo, path);
        assert_eq!(w["is_kode_managed"], true, "{w}");
        assert_eq!(w["status"], json!(status), "{w}");
        assert_eq!(w["merge_evidence"]["source"], "github_pr_squash", "{w}");
        assert_eq!(w["lifecycle"], "merged_pending_sync", "{w}");
        assert_eq!(w["session_online"], false, "{w}");
        assert_eq!(w["dirty"], false, "{w}");
        assert_eq!(w["unpushed_count"], 0, "{w}");
        assert_eq!(w["cleanable"], true, "{w}");
    }
    // A live agent (parked or busy) still pins its checkout.
    for path in [&agent_idle, &agent_busy] {
        let w = f.worktree(&repo, path);
        assert_eq!(w["session_online"], true, "{w}");
        assert_eq!(w["cleanable"], false, "{w}");
        assert_eq!(cleanup(&f.hub, CleanupInput { worktree_path: Some(key(path)), ..Default::default() })
            .unwrap()["skipped"][0]["reason"], "session_online");
    }
    let dirty = f.worktree(&repo, &cold_dirty);
    assert_eq!(dirty["dirty"], true, "{dirty}");
    assert_eq!(dirty["cleanable"], false, "{dirty}");
    assert_eq!(cleanup(&f.hub, CleanupInput { worktree_path: Some(key(&cold_dirty)), ..Default::default() })
        .unwrap()["skipped"][0]["reason"], "dirty");
    let unmerged_w = f.worktree(&repo, &unmerged);
    assert_eq!(unmerged_w["session_online"], false, "{unmerged_w}");
    assert!(unmerged_w["merge_evidence"].is_null(), "{unmerged_w}");
    assert_eq!(unmerged_w["cleanable"], false, "{unmerged_w}");
    let refused = cleanup(&f.hub, CleanupInput { worktree_path: Some(key(&unmerged)), ..Default::default() }).unwrap();
    assert!(refused["removed"].as_array().unwrap().is_empty(), "{refused}");
    let reason = refused["skipped"][0]["reason"].as_str().unwrap_or_default();
    assert!(reason == "unpushed" || reason.starts_with("not_merged:"), "{refused}");

    // Both the explicit cleanup and the TTL pass can now reclaim them.
    let removed = cleanup(&f.hub, CleanupInput { worktree_path: Some(key(&cold_none)), ..Default::default() }).unwrap();
    assert_eq!(removed["removed"][0]["path"], key(&cold_none).as_str(), "{removed}");
    assert!(!cold_none.exists());
    let pass = maintain(&f.hub, now() + 73 * 3_600_000).unwrap();
    let reclaimed: Vec<&str> = pass["removed"].as_array().unwrap().iter()
        .filter_map(|row| row["path"].as_str()).collect();
    assert!(reclaimed.contains(&key(&cold_review).as_str()), "{pass}");
    assert!(reclaimed.contains(&key(&cold_done).as_str()), "{pass}");
    heartbeat.abort();
    assert!(agent_idle.exists() && agent_busy.exists() && cold_dirty.exists() && unmerged.exists(), "{pass}");
}
