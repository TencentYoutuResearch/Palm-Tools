//! Offline regression set for the P0/P1 memory recall fixes. Every case uses
//! an isolated temp vault; no user data or absolute machine path is involved.
use kode_memory::{
    store::{
        backfill_metadata, derive_path_metadata, migrate_scopes, ProposalDetails, ProposeResult,
        ScopeAlias, STARTUP_CONTEXT_BUDGET_BYTES,
    },
    Kind, MemoryStore, Scope,
};
use std::path::Path;
use tempfile::TempDir;

fn scopes() -> Vec<String> {
    vec!["project:desk".to_owned(), "shared".to_owned()]
}

fn seed(store: &mut MemoryStore, scope: Scope, body: &str, subsystem: Option<&str>, paths: Vec<String>) -> String {
    store
        .write_for_test_full(
            "tester",
            None,
            scope,
            body,
            vec!["memory".into()],
            Some(0.9),
            Kind::Invariant,
            subsystem.map(str::to_owned),
            paths,
            vec![],
        )
        .unwrap()
}

#[test]
fn long_mixed_language_queries_recover_synonyms_without_false_positives() {
    let tmp = TempDir::new().unwrap();
    let mut store = MemoryStore::open(tmp.path()).unwrap();
    let recall = seed(
        &mut store,
        Scope::Project("desk".into()),
        "启动快照必须任务感知：热启动时的召回零命中率要靠方言同义词扩展修复。",
        None,
        vec![],
    );
    let noise = seed(
        &mut store,
        Scope::Project("desk".into()),
        "按钮配色改为浅灰，无其它影响。",
        None,
        vec![],
    );
    for query in [
        "请问为什么热启动的快照召回会出现零命中？应该怎么修复召回率",
        "startup snapshot recall has a zero-hit problem in mixed language queries",
        "召回 recall 热启动 startup",
    ] {
        let hits = store.agent_search(&scopes(), query, None, 5).unwrap();
        assert!(hits.iter().any(|hit| hit.id == recall), "missed for {query}");
        assert!(!hits.iter().any(|hit| hit.id == noise), "false positive for {query}");
    }
    // A long sentence must not dilute coverage into an empty result.
    let long = "我们在这个仓库里排查了很久，想请你帮忙看看".repeat(4) + "启动快照召回零命中";
    assert!(store
        .agent_search(&scopes(), &long, None, 5)
        .unwrap()
        .iter()
        .any(|hit| hit.id == recall));
}

#[test]
fn applies_to_and_subsystem_weight_active_paths() {
    let tmp = TempDir::new().unwrap();
    let mut store = MemoryStore::open(tmp.path()).unwrap();
    let matching = seed(
        &mut store,
        Scope::Project("desk".into()),
        "上下文预算按 UTF-8 字节截断，不能腰斩中文句子。",
        Some("crates/kode-memory"),
        vec!["crates/kode-memory/**".into()],
    );
    let other = seed(
        &mut store,
        Scope::Project("desk".into()),
        "上下文预算按 UTF-8 字节截断，不能腰斩中文句子。",
        Some("apps/gui"),
        vec!["apps/gui/**".into()],
    );
    let hits = store
        .agent_search(&scopes(), "上下文预算 中文截断", Some("crates/kode-memory/src/context.rs"), 5)
        .unwrap();
    assert_eq!(hits.len(), 2);
    assert_eq!(hits[0].id, matching, "path-weighted fact must rank first");
    assert!(hits[0].score > hits[1].score);
    let boot = store
        .memory_context(&scopes(), None, Some("crates/kode-memory/src/context.rs"), 6)
        .unwrap();
    assert!(boot.iter().any(|hit| hit.id == matching));
    assert!(!boot.iter().any(|hit| hit.id == other));
    assert!(boot.iter().map(|h| h.snippet.len() + h.scope.len() + 64).sum::<usize>() <= STARTUP_CONTEXT_BUDGET_BYTES);
}

#[test]
fn startup_snapshot_is_quota_diverse_and_preserves_full_titles() {
    let tmp = TempDir::new().unwrap();
    let mut store = MemoryStore::open(tmp.path()).unwrap();
    for i in 0..8 {
        seed(
            &mut store,
            Scope::Project("desk".into()),
            &format!("核心不变量 {i}: 所有写入必须经过审核队列，不能绕过 review。"),
            None,
            vec![],
        );
    }
    for i in 0..8 {
        store
            .write_for_test_full(
                "tester",
                None,
                Scope::Project("desk".into()),
                &format!("Gotcha {i}: 编译缓存污染会让 coder context 失效。"),
                vec![],
                Some(0.8),
                Kind::Gotcha,
                None,
                vec![],
                vec![],
            )
            .unwrap();
    }
    let rows = store.memory_context(&scopes(), None, None, 6).unwrap();
    assert_eq!(rows.len(), 6);
    assert!(rows.iter().filter(|hit| hit.kind == "invariant").count() <= 2, "core quota");
    assert!(rows.iter().any(|hit| hit.kind == "gotcha"), "task pool must not be homogeneous");
    assert!(rows.iter().all(|hit| !hit.snippet.is_empty()));
}

#[test]
fn proposal_auto_derives_metadata_and_backfill_is_idempotent() {
    let tmp = TempDir::new().unwrap();
    let mut store = MemoryStore::open(tmp.path()).unwrap();
    let details = ProposalDetails {
        evidence: vec!["crates/kode-memory/src/context.rs:42".into()],
        ..Default::default()
    };
    let proposal = store
        .propose_with_details(
            "tester", None, Scope::Project("desk".into()),
            "修改 `crates/kode-memory/src/retrieval.rs` 时必须保持中英文同义词表可扩展。",
            vec![], None, None, None, false, Some(Kind::Gotcha), None, details,
        )
        .unwrap();
    let ProposeResult::Accepted { id } = proposal else { panic!("proposal rejected") };
    let pending = store.read_pending(&id).unwrap();
    assert_eq!(pending.meta.subsystem.as_deref(), Some("crates/kode-memory"));
    assert!(pending.meta.applies_to.contains(&"crates/kode-memory/src/retrieval.rs".to_owned()));
    store.review(&id, kode_memory::store::Verdict::Approve).unwrap();

    // Simulate an old fact with no metadata, then backfill twice.
    let legacy = seed(
        &mut store,
        Scope::Project("desk".into()),
        "旧事实引用 `apps/gui/src/lib/ipc.ts`，缺少路径元数据。",
        None,
        vec![],
    );
    let first = backfill_metadata(tmp.path(), false).unwrap();
    assert!(first.metadata.iter().any(|item| item.id == legacy));
    assert!(store.read(&legacy).unwrap().meta.paths_inferred);
    assert!(store.memory_context(&scopes(), Some("旧事实引用"), None, 6).unwrap().iter().any(|h| h.id == legacy));
    let conn = rusqlite::Connection::open(tmp.path().join(".kode/index.sqlite")).unwrap();
    let covered: (i64, i64) = conn
        .query_row(
            "SELECT SUM(applies_to <> '[]'), SUM(subsystem IS NOT NULL) FROM facts WHERE deprecated = 0",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert!(covered.0 >= 2 && covered.1 >= 2);
    let second = backfill_metadata(tmp.path(), true).unwrap();
    assert!(second.metadata.is_empty(), "backfill must be idempotent");
    let (paths, subsystem) = derive_path_metadata("见 `apps/gui/src/lib/ipc.ts`。", &[]);
    assert_eq!(paths, vec!["apps/gui/src/lib/ipc.ts"]);
    assert_eq!(subsystem.as_deref(), Some("apps/gui"));
}

#[test]
fn scope_migration_merges_worktree_and_subdirectory_scopes_idempotently() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();
    let mut store = MemoryStore::open(root).unwrap();
    let mono = root.join("checkout/mono");
    let inner = mono.join("crates/kode");
    let worktrees = root.join("cache/kode/worktrees/mono");
    let worktree = worktrees.join("kode-fix-1a2b3c");
    std::fs::create_dir_all(mono.join(".git")).unwrap();
    std::fs::create_dir_all(&inner).unwrap();
    std::fs::create_dir_all(&worktree).unwrap();
    std::fs::create_dir_all(root.join(".kode")).unwrap();
    {
        let db = rusqlite::Connection::open(root.join(".kode/projects.sqlite")).unwrap();
        db.execute_batch("CREATE TABLE projects(path TEXT PRIMARY KEY, scope TEXT NOT NULL UNIQUE)").unwrap();
        for (path, scope) in [
            (mono.clone(), "project:mono"),
            (inner.clone(), "project:kode"),
            (worktree.clone(), "project:kode-fix-1a2b3c"),
        ] {
            db.execute(
                "INSERT INTO projects(path, scope) VALUES (?1, ?2)",
                rusqlite::params![path.canonicalize().unwrap().to_str().unwrap(), scope],
            )
            .unwrap();
        }
    }
    let main_id = seed(&mut store, Scope::Project("mono".into()), "主仓规则: 必须审核。", None, vec![]);
    let split_id = seed(&mut store, Scope::Project("kode".into()), "子目录规则: 不能绕过审核。", None, vec![]);
    let orphan_id = seed(&mut store, Scope::Project("kode-fix-1a2b3c".into()), "worktree 规则: 升级后归一。", None, vec![]);
    drop(store);

    let preview = migrate_scopes(root, true, true, &[]).unwrap();
    assert_eq!(preview.facts_moved, 2);
    assert!(preview.aliases.iter().any(|ScopeAlias { from_scope, to_scope, .. }|
        from_scope == "project:kode" && to_scope == "project:mono"));
    assert!(!preview.aliases.is_empty());
    let applied = migrate_scopes(root, false, true, &[]).unwrap();
    assert_eq!(applied.facts_moved, 2);
    let again = migrate_scopes(root, true, false, &[]).unwrap();
    assert_eq!(again.facts_moved, 0, "migration must be idempotent");
    assert!(again.aliases.is_empty());

    let store = MemoryStore::open(root).unwrap();
    for id in [main_id, split_id, orphan_id] {
        assert_eq!(store.read(&id).unwrap().meta.scope, "project:mono");
    }
    // New cwd resolution always lands on the Git common root scope.
    assert_eq!(
        kode_memory::runtime_context::project_scope(root, &inner).unwrap().as_deref(),
        Some("project:mono")
    );
    assert_eq!(
        kode_memory::runtime_context::project_scope(root, &worktree).unwrap().as_deref(),
        Some("project:mono")
    );
    let _ = Path::new("");
}

#[test]
fn task_and_file_hits_precede_general_invariants_even_with_one_slot() {
    let tmp = TempDir::new().unwrap();
    let mut store = MemoryStore::open(tmp.path()).unwrap();
    let project = Scope::Project("desk".into());
    let target = store.write_for_test_full(
        "tester", None, project.clone(), "UniqueScheduler crashes on restart",
        vec![], Some(0.9), Kind::Gotcha, None, vec![], vec![],
    ).unwrap();
    let path_only = store.write_for_test_full(
        "tester", None, project.clone(), "Special file rule", vec![], Some(0.8),
        Kind::Gotcha, None, vec!["apps/gui/**".into()], vec![],
    ).unwrap();
    for i in 0..50 {
        seed(&mut store, project.clone(), &format!("Generic invariant {i}"), None, vec![]);
    }
    for limit in [1, 2] {
        let task = store.memory_context(&scopes(), Some("UniqueScheduler"), None, limit).unwrap();
        assert_eq!(task[0].id, target);
        let path = store.memory_context(&scopes(), None, Some(r".\apps\gui\file.rs"), limit).unwrap();
        assert_eq!(path[0].id, path_only);
    }
    let unsafe_path = store.memory_context(&scopes(), None, Some("apps/gui/../other/a.rs"), 8).unwrap();
    assert!(!unsafe_path.iter().any(|h| h.id == path_only));
    let general = store.memory_context(&scopes(), None, None, 6).unwrap();
    assert!(general.iter().any(|h| h.id == target));
}
