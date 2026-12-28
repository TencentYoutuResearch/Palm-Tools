//! Private registry and read-only migration regressions, without touching a host vault.
use kode_memory::{
    runtime_context::project_scope,
    store::{backfill_metadata, migrate_scopes},
    Fact, MemoryStore, Scope,
};
use rusqlite::{params, Connection};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
};

fn repo(path: &Path) {
    fs::create_dir_all(path.join(".git")).unwrap();
}

fn bind_legacy(root: &Path, dir: &Path, scope: &str) {
    let db = Connection::open(root.join(".kode/projects.sqlite")).unwrap();
    db.execute(
        "INSERT INTO projects(path,scope) VALUES (?1,?2)",
        params![dir.canonicalize().unwrap().to_str().unwrap(), scope],
    )
    .unwrap();
}

fn seed(store: &mut MemoryStore, scope: &str, text: &str) -> String {
    store
        .write_for_test(
            "agent",
            None,
            Scope::parse(scope).unwrap(),
            text,
            vec![],
            Some(0.95),
        )
        .unwrap()
}

#[test]
fn first_visit_from_codex_worktree_respects_checkout_and_local_boundaries() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("vault-root");
    let primary = tmp.path().join("repo/foo");
    let admin = primary.join(".git/worktrees/foo-1");
    let linked = tmp.path().join(".codex/worktrees/f001/foo");
    fs::create_dir_all(&admin).unwrap();
    fs::create_dir_all(linked.join("lib/src")).unwrap();
    fs::write(admin.join("commondir"), "../..\n").unwrap();
    fs::write(admin.join("gitdir"), linked.join(".git").to_str().unwrap()).unwrap();
    fs::write(
        linked.join(".git"),
        format!("gitdir: {}\n", admin.display()),
    )
    .unwrap();
    let scope = |dir: &Path| project_scope(&root, dir).unwrap().unwrap();
    assert_eq!(scope(&linked.join("lib/src")), "project:foo");
    assert_eq!(scope(&primary), "project:foo");
    assert_eq!(scope(&linked), "project:foo");

    fs::write(linked.join("lib/.kode-memory-scope"), "isolated").unwrap();
    assert_eq!(scope(&linked.join("lib/src")), "project:isolated");
    repo(&linked.join("lib/vendor"));
    assert_eq!(scope(&linked.join("lib/vendor")), "project:vendor");
    fs::create_dir_all(linked.join("sub")).unwrap();
    fs::write(linked.join("sub/.git"), "gitdir: ../.git/modules/sub").unwrap();
    assert_eq!(scope(&linked.join("sub")), "project:sub");
    fs::create_dir_all(primary.join("core")).unwrap();
    fs::write(primary.join("core/.kode-memory-scope"), "kernel").unwrap();
    fs::create_dir_all(linked.join("core")).unwrap();
    assert_eq!(scope(&linked.join("core")), scope(&primary.join("core")));
    assert_eq!(scope(&primary.join("core")), "project:kernel");
    fs::write(linked.join(".kode-memory-scope"), "local-only").unwrap();
    assert_eq!(scope(&linked), "project:local-only");
    assert_eq!(scope(&primary), "project:foo");
    assert!(migrate_scopes(&root, true, false, &[])
        .unwrap()
        .aliases
        .is_empty());
}

#[test]
fn duplicate_basenames_and_orphan_names_are_never_guessed() {
    let t = tempfile::tempdir().unwrap();
    let root = t.path();
    let a = root.join("a/demo");
    let b = root.join("b/demo");
    let mono = root.join("elsewhere/mono");
    for p in [&a, &b, &mono] {
        repo(p);
    }
    let scope = |p: &Path| project_scope(root, p).unwrap().unwrap();
    assert_eq!(scope(&a), "project:demo");
    let second = scope(&b);
    assert!(second.starts_with("project:demo-"));
    assert_eq!(scope(&mono), "project:mono");
    let cleaned = root.join("cache/kode/worktrees/demo/kode-fix-aabbcc");
    let other = root.join("cache/kode/worktrees/mono/kode-test-123abc");
    let inner = b.join("src/module");
    for p in [&cleaned, &other, &inner] {
        fs::create_dir_all(p).unwrap();
    }
    bind_legacy(root, &cleaned, "project:kode-fix-aabbcc");
    bind_legacy(root, &other, "project:kode-test-123abc");
    bind_legacy(root, &inner, "project:module");
    assert_eq!(project_scope(root, &cleaned).unwrap(), None);
    let mut store = MemoryStore::open(root).unwrap();
    let id = seed(&mut store, &second, "Second checkout only");
    let orphan = seed(&mut store, "project:kode-old-abcd12", "Unproven origin");
    let child = seed(&mut store, "project:module", "Nested module");
    drop(store);
    let report = migrate_scopes(root, false, false, &[]).unwrap();
    assert_eq!(report.aliases.len(), 2);
    assert!(report
        .ambiguous_scopes
        .contains(&"project:kode-old-abcd12".into()));
    assert!(report
        .ambiguous_scopes
        .contains(&"project:kode-fix-aabbcc".into()));
    let store = MemoryStore::open(root).unwrap();
    assert_eq!(store.read(&id).unwrap().meta.scope, second);
    assert_eq!(store.read(&child).unwrap().meta.scope, second);
    assert_eq!(
        store.read(&orphan).unwrap().meta.scope,
        "project:kode-old-abcd12"
    );
    assert_eq!(scope(&b), second);
}

#[test]
fn verified_subdirectory_alias_is_readable_until_a_marker_or_nested_repo_is_added() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let parent = root.join("checkout/mono");
    let sub = parent.join("inner");
    repo(&parent);
    fs::create_dir_all(&sub).unwrap();
    let scopes = vec![
        project_scope(root, &parent).unwrap().unwrap(),
        "shared".to_owned(),
    ];
    bind_legacy(root, &sub, "project:inner");
    let mut store = MemoryStore::open(root).unwrap();
    let id = seed(
        &mut store,
        "project:inner",
        "LegacySemaphore must use a single writer",
    );
    let unrelated = seed(
        &mut store,
        "project:extra",
        "LegacySemaphore private instructions",
    );
    assert_eq!(project_scope(root, &sub).unwrap().unwrap(), scopes[0]);
    let search = |store: &MemoryStore| {
        store
            .agent_search(&scopes, "LegacySemaphore", None, 5)
            .unwrap()
    };
    assert_eq!(search(&store)[0].id, id);
    assert_eq!(
        store
            .memory_context(&scopes, Some("LegacySemaphore"), None, 1)
            .unwrap()[0]
            .id,
        id
    );
    assert_eq!(store.agent_recent(&scopes, 2, 5).unwrap()[0].id, id);
    assert_eq!(
        store.agent_read(&scopes, &id).unwrap().fact.meta.scope,
        "project:inner"
    );
    assert!(store.agent_read(&["shared".into()], &id).is_err());
    assert!(store.agent_read(&scopes, &unrelated).is_err());
    assert!(store.record_feedback(&scopes, &id, "one", true).unwrap());
    let marker = sub.join(".kode-memory-scope");
    fs::write(&marker, "inner").unwrap();
    assert!(search(&store).is_empty());
    assert!(store.agent_read(&scopes, &id).is_err());
    assert!(migrate_scopes(root, true, false, &[])
        .unwrap()
        .aliases
        .is_empty());
    fs::remove_file(marker).unwrap();
    repo(&sub);
    assert!(search(&store).is_empty());
    assert!(migrate_scopes(root, true, false, &[])
        .unwrap()
        .aliases
        .is_empty());
}

fn contents(dir: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
    let mut map = BTreeMap::new();
    for entry in fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            map.extend(contents(&path));
        } else {
            map.insert(path.clone(), fs::read(path).unwrap());
        }
    }
    map
}

#[test]
fn preview_cannot_reconcile_notes_create_databases_or_clean_pending_files() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("empty");
    migrate_scopes(&root, true, true, &[]).unwrap();
    backfill_metadata(&root, true).unwrap();
    assert!(!root.exists());
    let mut store = MemoryStore::open(&root).unwrap();
    let old = seed(&mut store, "project:demo", "Old rule");
    let new = seed(&mut store, "project:demo", "Replacement for `src/lib.rs`");
    let mut fact: Fact = store.read(&new).unwrap();
    drop(store);
    fact.meta.supersedes = Some(old);
    let path = fs::read_dir(root.join("vault/facts"))
        .unwrap()
        .flatten()
        .find(|e| e.file_name().to_string_lossy().starts_with(&new))
        .unwrap()
        .path();
    fs::write(path, fact.to_markdown().unwrap()).unwrap();
    fs::write(
        root.join("vault/pending").join(format!("{new}.md")),
        fact.to_markdown().unwrap(),
    )
    .unwrap();
    let before = contents(&root);
    let report = migrate_scopes(&root, true, true, &[]).unwrap();
    assert_eq!(report.metadata.len(), 1);
    assert_eq!(backfill_metadata(&root, true).unwrap().metadata.len(), 1);
    assert_eq!(before, contents(&root));
}

#[test]
fn explicit_override_has_one_final_destination_in_preview_and_apply() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let mono = root.join("mono");
    let inner = mono.join("inner");
    repo(&mono);
    fs::create_dir_all(&inner).unwrap();
    project_scope(root, &mono).unwrap();
    bind_legacy(root, &inner, "project:inner");
    let mut store = MemoryStore::open(root).unwrap();
    let id = seed(&mut store, "project:inner", "Legacy configuration");
    drop(store);
    let args = [("project:inner".into(), "project:confirmed".into())];
    let before = contents(root);
    let preview = migrate_scopes(root, true, false, &args).unwrap();
    assert_eq!(preview.aliases.len(), 1);
    assert_eq!(preview.aliases[0].to_scope, "project:confirmed");
    assert!(preview.registry_removals[0].contains("project:confirmed"));
    assert!(migrate_scopes(
        root,
        false,
        false,
        &[("project:inner".into(), "shared".into())]
    )
    .is_err());
    assert_eq!(before, contents(root));
    let applied = migrate_scopes(root, false, false, &args).unwrap();
    assert_eq!(applied.registry_removals, preview.registry_removals);
    assert_eq!(
        MemoryStore::open(root)
            .unwrap()
            .read(&id)
            .unwrap()
            .meta
            .scope,
        "project:confirmed"
    );
    assert_eq!(
        migrate_scopes(root, true, false, &args).unwrap().changes(),
        0
    );
}

#[test]
fn pending_only_remap_is_visible_in_preview_and_still_needs_review() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let mut store = MemoryStore::open(root).unwrap();
    let draft = store
        .propose(
            "author",
            None,
            Scope::Project("old".into()),
            "Unreviewed configuration rule",
            vec![],
            None,
            None,
            None,
            false,
            None,
            None,
        )
        .unwrap();
    let kode_memory::store::ProposeResult::Accepted { id } = draft else {
        panic!()
    };
    drop(store);
    let aliases = [("project:old".to_owned(), "project:new".to_owned())];
    let before = contents(root);
    let preview = migrate_scopes(root, true, false, &aliases).unwrap();
    assert_eq!(preview.pending_moved, 1);
    assert_eq!(preview.facts_moved, 0);
    assert_eq!(before, contents(root));
    assert_eq!(
        migrate_scopes(root, false, false, &aliases)
            .unwrap()
            .pending_moved,
        1
    );
    let store = MemoryStore::open(root).unwrap();
    assert_eq!(store.read_pending(&id).unwrap().meta.scope, "project:new");
    assert!(store.read(&id).is_err());
    assert_eq!(
        migrate_scopes(root, true, false, &aliases)
            .unwrap()
            .changes(),
        0
    );
}

#[test]
fn expired_or_disputed_target_cannot_retire_the_only_usable_copy() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let mut store = MemoryStore::open(root).unwrap();
    let expired = seed(&mut store, "project:mono", "PermanentSemaphore is required");
    let disputed = seed(&mut store, "project:mono", "PermanentMailbox is required");
    let fresh = seed(&mut store, "project:old", "PermanentSemaphore is required");
    let verified = seed(&mut store, "project:old", "PermanentMailbox is required");
    let scopes = vec!["project:mono".to_owned()];
    store
        .record_feedback(&scopes, &disputed, "negative", false)
        .unwrap();
    let mut fact = store.read(&expired).unwrap();
    drop(store);
    fact.meta.ttl_days = Some(1);
    fact.meta.created = "2020-01-01T00:00:00Z".into();
    let path = fs::read_dir(root.join("vault/facts"))
        .unwrap()
        .flatten()
        .find(|e| e.file_name().to_string_lossy().starts_with(&expired))
        .unwrap()
        .path();
    fs::write(path, fact.to_markdown().unwrap()).unwrap();
    let aliases = [("project:old".to_owned(), "project:mono".to_owned())];
    assert_eq!(
        migrate_scopes(root, true, false, &aliases)
            .unwrap()
            .facts_deprecated,
        0
    );
    assert_eq!(
        migrate_scopes(root, false, false, &aliases)
            .unwrap()
            .facts_deprecated,
        0
    );
    let store = MemoryStore::open(root).unwrap();
    assert!(store.fact_health(&expired).unwrap().expired);
    assert!(store.fact_health(&disputed).unwrap().needs_review);
    let hits = store.memory_context(&scopes, None, None, 5).unwrap();
    for id in [fresh, verified] {
        assert!(hits.iter().any(|h| h.id == id));
    }
}

#[tokio::test]
async fn returned_alias_can_be_read_but_never_selected_for_writing() {
    use kode_memory::{
        mcp_server::{agent_tool, AgentIdentity},
        BudgetStore,
    };
    use serde_json::json;
    use tokio::sync::Mutex;
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let mono = root.join("mono");
    let inner = mono.join("inner");
    repo(&mono);
    fs::create_dir_all(&inner).unwrap();
    let primary = project_scope(root, &mono).unwrap();
    bind_legacy(root, &inner, "project:inner");
    let mut store = MemoryStore::open(root).unwrap();
    let id = seed(&mut store, "project:inner", "Semaphore alias rule");
    let store = Mutex::new(store);
    let budget = Mutex::new(BudgetStore::open(root).unwrap());
    let identity = AgentIdentity {
        author: "agent".into(),
        session: "test".into(),
        usage_session: None,
        default_scope: primary,
        project_scope: None,
        authorized_scopes: Vec::new(),
        bot_scope: None,
        record_usage: false,
    };
    let results = agent_tool(
        "memory_search",
        &json!({"query":"Semaphore","compact":true}),
        &store,
        &budget,
        &identity,
    )
    .await
    .unwrap();
    let scope = &results["hits"][0]["scope"];
    assert_eq!(scope, "project:inner");
    assert!(agent_tool(
        "memory_read",
        &json!({"scope":scope, "id":id}),
        &store,
        &budget,
        &identity
    )
    .await
    .is_ok());
    assert!(agent_tool(
        "memory_propose",
        &json!({"scope":scope,"rule": "Cannot write from here", "why": "Verified by the fixture."}),
        &store,
        &budget,
        &identity
    )
    .await
    .is_err());
    assert!(store.lock().await.list_pending().unwrap().is_empty());
}
