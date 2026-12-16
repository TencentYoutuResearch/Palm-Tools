//! Owner review, deduplication and recovery on isolated Markdown vaults.
use kode_memory::{
    store::{ProposeResult, Verdict},
    Kind, MemoryStore, ProposalDetails, Scope,
};
use std::fs;
use tempfile::tempdir;

const RULE: &str = "Always validate cache entries before restoring a session";

fn propose(store: &mut MemoryStore, body: &str, details: ProposalDetails) -> ProposeResult {
    store
        .propose_with_details(
            "tester",
            Some("test-session"),
            Scope::Shared,
            body,
            vec![],
            None,
            None,
            None,
            false,
            Some(Kind::Invariant),
            None,
            details,
        )
        .unwrap()
}

fn accepted(result: ProposeResult) -> String {
    match result {
        ProposeResult::Accepted { id } => id,
        other => panic!("expected pending proposal, got {other:?}"),
    }
}

#[test]
fn approval_starts_ttl_after_a_long_review_queue_and_survives_index_loss() {
    for verdict in [
        Verdict::Approve,
        Verdict::EditThenApprove {
            body: Some(format!("{RULE} on startup")),
            tags: None,
            scope: None,
            confidence: None,
            related: None,
            contradicts: None,
            title: None,
        },
    ] {
        let root = tempdir().unwrap();
        let mut store = MemoryStore::open(root.path()).unwrap();
        let id = accepted(propose(
            &mut store,
            RULE,
            ProposalDetails {
                ttl_days: Some(1),
                ..Default::default()
            },
        ));
        let pending = root.path().join(format!("vault/pending/{id}.md"));
        let created = store.read_pending(&id).unwrap().meta.created;
        let past = "2020-01-01T00:00:00Z";
        let note = fs::read_to_string(&pending)
            .unwrap()
            .replace(&created, past);
        fs::write(pending, note).unwrap();
        store.review(&id, verdict).unwrap();
        drop(store);
        fs::remove_file(root.path().join(".kode/index.sqlite")).unwrap();
        let store = MemoryStore::open(root.path()).unwrap();
        let scopes = ["shared".to_owned()];
        let meta = store.agent_read(&scopes, &id).unwrap().fact.meta;
        assert_eq!(meta.created, past);
        assert!(meta.last_verified_at.is_some());
        assert!(!store.fact_health(&id).unwrap().expired);
        assert_eq!(
            store.agent_search(&scopes, "cache", None, 1).unwrap()[0].id,
            id
        );
    }
}

#[test]
fn inferred_paths_merge_evidence_without_restricting_duplicate_identity() {
    let root = tempdir().unwrap();
    let mut store = MemoryStore::open(root.path()).unwrap();
    let evidence = |path: &str| ProposalDetails {
        evidence: vec![path.to_string()],
        ..Default::default()
    };
    let id = accepted(propose(&mut store, RULE, evidence("src/cache.rs")));
    let again = propose(&mut store, RULE, evidence("tests/cache.rs:3"));
    assert!(matches!(again, ProposeResult::Duplicate(d) if d.pending && d.existing_id == id));
    let draft = store.read_pending(&id).unwrap();
    assert!(draft.meta.paths_inferred);
    assert_eq!(draft.meta.applies_to, ["src/cache.rs", "tests/cache.rs"]);
    assert_eq!(draft.meta.evidence.len(), 2);
    store.review(&id, Verdict::Approve).unwrap();
    drop(store);

    let mut store = MemoryStore::open(root.path()).unwrap();
    assert!(store.read(&id).unwrap().meta.paths_inferred);
    for text in [RULE.to_owned(), format!("{RULE} on startup")] {
        let again = propose(&mut store, &text, ProposalDetails::default());
        assert!(matches!(again, ProposeResult::Duplicate(d) if !d.pending && d.existing_id == id));
    }
    let explicit = accepted(propose(
        &mut store,
        RULE,
        ProposalDetails {
            applies_to: draft.meta.applies_to,
            ..Default::default()
        },
    ));
    store.review(&explicit, Verdict::Approve).unwrap();
    assert!(!store.read(&explicit).unwrap().meta.paths_inferred);
    let scopes = ["shared".to_string()];
    for query in [None, Some("cache")] {
        for path in [None, Some("other/main.rs")] {
            let context = store.memory_context(&scopes, query, path, 6).unwrap();
            assert_eq!(context.len(), 1);
            assert_eq!(context[0].id, id);
        }
    }
    let context = store
        .memory_context(&scopes, Some("cache"), Some("src/cache.rs"), 6)
        .unwrap();
    assert_eq!(context.len(), 2);
}

#[test]
fn upgrading_the_index_keeps_legacy_explicit_paths_and_recall_counts() {
    let root = tempdir().unwrap();
    let mut store = MemoryStore::open(root.path()).unwrap();
    let id = accepted(propose(
        &mut store,
        RULE,
        ProposalDetails {
            applies_to: vec!["src/cache/**".into()],
            ..Default::default()
        },
    ));
    store.review(&id, Verdict::Approve).unwrap();
    store
        .record_recall("before-upgrade", std::slice::from_ref(&id), None, None)
        .unwrap();
    let dir = root.path().join("vault/facts");
    let note = fs::read_dir(dir).unwrap().next().unwrap().unwrap().path();
    let before = fs::read_to_string(&note).unwrap();
    assert!(!before.contains("paths_inferred:"));
    drop(store);
    let db = rusqlite::Connection::open(root.path().join(".kode/index.sqlite")).unwrap();
    db.execute_batch("ALTER TABLE facts DROP COLUMN paths_inferred")
        .unwrap();
    drop(db);

    let store = MemoryStore::open(root.path()).unwrap();
    let scopes = ["shared".to_owned()];
    assert!(!store.read(&id).unwrap().meta.paths_inferred);
    let wrong = store
        .memory_context(&scopes, Some("cache"), Some("src/main.rs"), 6)
        .unwrap();
    assert!(wrong.is_empty());
    let matching = store
        .memory_context(&scopes, Some("cache"), Some("src/cache/read.rs"), 6)
        .unwrap();
    assert_eq!(matching[0].id, id);
    assert_eq!(matching[0].recall_count, 1);
    assert_eq!(fs::read_to_string(&note).unwrap(), before);
}

#[test]
fn malformed_fact_preserves_the_previous_index_until_repaired() {
    let root = tempdir().unwrap();
    let mut store = MemoryStore::open(root.path()).unwrap();
    let id = accepted(propose(&mut store, RULE, ProposalDetails::default()));
    store.review(&id, Verdict::Approve).unwrap();
    let dir = root.path().join("vault/facts");
    let original = fs::read_dir(&dir).unwrap().next().unwrap().unwrap().path();
    let note = dir.join("Renamed.md");
    fs::rename(original, &note).unwrap();
    fs::write(dir.join("Inbox.md"), "Unrelated note").unwrap();
    fs::write(dir.join("Daily.md"), "---\ntitle: Today\n---\nOther note").unwrap();
    store.reconcile().unwrap();
    let valid = fs::read_to_string(&note).unwrap();
    // The legacy Git union merge can leave two values for the same key.
    let duplicate = valid.replace("confidence:", "confidence: 0.7\nconfidence:");
    for broken in [duplicate.as_str(), "truncated"] {
        fs::write(&note, broken).unwrap();
        let error = store.reconcile().unwrap_err();
        assert!(error.to_string().contains("Renamed.md"));
        assert_eq!(store.count().unwrap(), 1);
        assert_eq!(store.search("cache", None, 1, false).unwrap()[0].id, id);
        assert_eq!(fs::read_to_string(&note).unwrap(), broken);
    }
    fs::write(&note, valid.replace("cache", "snapshot")).unwrap();
    assert_eq!(store.reconcile().unwrap(), 1);
    assert_eq!(store.search("snapshot", None, 1, false).unwrap()[0].id, id);
}

#[test]
fn verified_aliases_detect_duplicates_without_expanding_the_write_scope() {
    use kode_memory::runtime_context::project_scope;

    let root = tempdir().unwrap();
    let repo = root.path().join("demo");
    let sub = repo.join("module");
    fs::create_dir_all(&sub).unwrap();
    let resolve = |dir: &std::path::Path| {
        let name = project_scope(root.path(), dir).unwrap().unwrap();
        Scope::parse(&name).unwrap()
    };
    // A legacy binding predates recognition of the enclosing Git project.
    let legacy = resolve(&sub);
    let mut store = MemoryStore::open(root.path()).unwrap();
    let old = store
        .write_for_test("old", None, legacy.clone(), RULE, vec![], None)
        .unwrap();
    let draft_body = "Flush the terminal backlog before resizing";
    let draft = accepted(
        store
            .propose(
                "old",
                None,
                legacy,
                draft_body,
                vec![],
                None,
                None,
                None,
                false,
                None,
                None,
            )
            .unwrap(),
    );
    let draft_path = root.path().join(format!("vault/pending/{draft}.md"));
    let before = fs::read(&draft_path).unwrap();
    fs::create_dir(repo.join(".git")).unwrap();
    let primary = resolve(&repo);
    assert_eq!(primary.as_str(), "project:demo");
    let submit = |store: &mut MemoryStore, body: &str, replaces: Option<String>, force: bool| {
        store.propose_with_details(
            "new",
            None,
            primary.clone(),
            body,
            vec![],
            replaces,
            None,
            None,
            force,
            None,
            None,
            ProposalDetails {
                evidence: vec!["src/check.rs".into()],
                ..Default::default()
            },
        )
    };
    let near = format!("{RULE} on startup");
    for (body, force) in [(RULE, true), (near.as_str(), false), (draft_body, false)] {
        let ProposeResult::Duplicate(info) = submit(&mut store, body, None, force).unwrap() else {
            panic!("expected duplicate in the verified legacy scope");
        };
        assert_eq!(info.candidates[0].scope, "project:module");
        if body == draft_body {
            assert!(info.pending && info.snippet.is_empty());
            assert_eq!(info.existing_id, draft);
        } else {
            assert!(!info.pending);
            assert_eq!(info.existing_id, old);
        }
    }
    assert_eq!(fs::read(draft_path).unwrap(), before);
    assert!(submit(&mut store, &near, Some(old.clone()), true).is_err());
    assert!(!store.read(&old).unwrap().meta.deprecated);
    let fresh = accepted(submit(&mut store, &near, None, true).unwrap());
    assert_eq!(
        store.read_pending(&fresh).unwrap().meta.scope,
        primary.as_str()
    );

    // An explicit isolation marker withdraws the read alias. Recheck it
    // under the review lock if the alias becomes visible again.
    let marker = sub.join(".kode-memory-scope");
    fs::write(&marker, "module").unwrap();
    let new = accepted(submit(&mut store, RULE, None, false).unwrap());
    fs::remove_file(marker).unwrap();
    assert!(store.review(&new, Verdict::Approve).is_err());
    assert!(store.read_pending(&new).is_ok());
}
