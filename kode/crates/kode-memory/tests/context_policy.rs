//! End-to-end scope, lifecycle and review checks on real isolated vaults.
use kode_memory::{
    store::{ProposeResult, Verdict},
    Kind, MemoryStore, ProposalDetails, Scope,
};
use tempfile::tempdir;

fn proposal(
    store: &mut MemoryStore,
    who: &str,
    body: &str,
    details: ProposalDetails,
) -> ProposeResult {
    store
        .propose_with_details(
            who,
            Some(who),
            Scope::Project("desk".into()),
            body,
            vec![],
            None,
            None,
            None,
            false,
            None,
            None,
            details,
        )
        .unwrap()
}
fn accepted(outcome: ProposeResult) -> String {
    match outcome {
        ProposeResult::Accepted { id } => id,
        other => panic!("{other:?}"),
    }
}
fn scopes() -> Vec<String> {
    vec!["project:desk".into(), "shared".into()]
}

#[test]
fn startup_prioritizes_rules_without_scope_keywords_and_excludes_foreign_links() {
    let root = tempdir().unwrap();
    let mut store = MemoryStore::open(root.path()).unwrap();
    let primary = accepted(proposal(
        &mut store,
        "alice",
        "必须合并高频终端输出",
        Default::default(),
    ));
    store.review(&primary, Verdict::Approve).unwrap();
    let foreign = store
        .write_for_test(
            "b",
            None,
            Scope::Bot("partner".into()),
            "终端输出不适用于当前项目",
            vec![],
            None,
        )
        .unwrap();
    store
        .update_relations(&primary, vec![foreign.clone()], vec![])
        .unwrap();
    let global = store
        .write_for_test(
            "user",
            None,
            Scope::Shared,
            "终端输出通用经验",
            vec![],
            None,
        )
        .unwrap();
    let boot = store.memory_context(&scopes(), None, None, 20).unwrap();
    assert_eq!(boot[0].id, primary);
    assert_eq!(boot[0].kind, "invariant");
    assert_eq!(boot[1].id, global);
    let hits = store.agent_search(&scopes(), "终端输出", None, 5).unwrap();
    assert_eq!(hits.len(), 2);
    for h in hits {
        assert!(h.relations.is_empty());
    }
    let read = store.agent_read(&scopes(), &primary).unwrap();
    assert!(read.fact.meta.related.is_empty() && read.relations.is_empty());
    assert!(store.agent_read(&scopes(), &foreign).is_err());
    assert!(store
        .agent_search(&[], "终端输出", None, 5)
        .unwrap()
        .is_empty());
    assert!(store
        .record_feedback(&scopes(), &foreign, "s", true)
        .is_err());
    assert_eq!(store.read(&primary).unwrap().meta.related, vec![foreign]);
}

#[test]
fn concurrent_duplicate_evidence_is_merged_without_publishing_or_logging_text() {
    let root = tempdir().unwrap();
    let mut handles = vec![];
    for who in ["bob", "alice"] {
        let mut s = MemoryStore::open(root.path()).unwrap();
        handles.push(std::thread::spawn(move || {
            proposal(
                &mut s,
                who,
                "UniquePrivateProposal 约定",
                ProposalDetails {
                    evidence: vec![format!("tests/{who}.rs")],
                    applies_to: vec!["src/**".into()],
                    ..Default::default()
                },
            )
        }));
    }
    let mut queued = 0;
    for handle in handles {
        match handle.join().unwrap() {
            ProposeResult::Accepted { .. } => queued += 1,
            ProposeResult::Duplicate(d) => assert!(d.pending && d.snippet.is_empty()),
            other => panic!("{other:?}"),
        }
    }
    assert_eq!(queued, 1);
    let mut store = MemoryStore::open(root.path()).unwrap();
    assert!(store
        .memory_context(&scopes(), None, None, 6)
        .unwrap()
        .is_empty());
    let pending = store.list_pending().unwrap();
    assert_eq!(pending.len(), 1);
    let p = &pending[0];
    assert_eq!(p.meta.contributors.len(), 1);
    assert_eq!(p.meta.evidence.len(), 2);
    store.review(&p.meta.id, Verdict::Approve).unwrap();
    for path in [None, Some("tests/a.rs")] {
        assert!(store
            .memory_context(&scopes(), Some("UniquePrivateProposal"), path, 6)
            .unwrap()
            .is_empty());
    }
    let hits = store
        .memory_context(&scopes(), None, Some("src/a.rs"), 6)
        .unwrap();
    assert_eq!(hits[0].id, p.meta.id);
    store
        .record_recall(
            "session",
            &[p.meta.id.clone()],
            Some("UniquePrivateProposal"),
            None,
        )
        .unwrap();
    store
        .bump_recall(&p.meta.id, Some("UniquePrivateProposal"))
        .unwrap();
    let logs = std::fs::read_to_string(store.metrics().path()).unwrap();
    assert!(!logs.contains("UniquePrivateProposal") && !logs.contains("source_secret"));
    assert!(!logs.contains("\"kind\":\"search\""));
}

#[test]
fn expired_items_are_owner_visible_and_only_owner_verification_renews_them() {
    let root = tempdir().unwrap();
    let mut store = MemoryStore::open(root.path()).unwrap();
    let id = accepted(proposal(
        &mut store,
        "a",
        "Rotate the example cache after upgrading",
        ProposalDetails {
            ttl_days: Some(7),
            ..Default::default()
        },
    ));
    store.review(&id, Verdict::Approve).unwrap();
    let dir = root.path().join("vault/facts");
    let note = std::fs::read_dir(&dir)
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    let mut f = store.read(&id).unwrap();
    f.meta.created = "2020-01-01T00:00:00Z".into();
    f.meta.last_verified_at = Some(f.meta.created.clone());
    std::fs::write(&note, f.to_markdown().unwrap()).unwrap();
    store.reconcile().unwrap();
    assert!(store.fact_health(&id).unwrap().expired);
    assert_eq!(store.search("cache", None, 5, false).unwrap().len(), 1);
    assert!(store.agent_read(&scopes(), &id).is_err());
    assert!(store
        .agent_recent(&scopes(), u64::MAX, 50)
        .unwrap()
        .is_empty());
    assert!(store
        .agent_search(&scopes(), "cache", None, 5)
        .unwrap()
        .is_empty());
    assert!(store
        .memory_context(&scopes(), None, None, 8)
        .unwrap()
        .is_empty());
    assert!(!store.verify_fact(&id).unwrap().expired);
    drop(store);
    let store = MemoryStore::open(root.path()).unwrap();
    let read = store.agent_read(&scopes(), &id).unwrap();
    assert_eq!(read.fact.meta.created, "2020-01-01T00:00:00Z");
    assert!(read.fact.meta.last_verified_at.is_some());
    assert_eq!(
        store
            .agent_search(&scopes(), "cache", None, 5)
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn feedback_is_not_approval_survives_index_loss_and_has_no_prompt_text() {
    let root = tempdir().unwrap();
    let mut store = MemoryStore::open(root.path()).unwrap();
    let id = store
        .write_for_test(
            "a",
            None,
            Scope::Shared,
            "Review this unique instruction",
            vec![],
            None,
        )
        .unwrap();
    assert!(store.record_feedback(&scopes(), &id, "one", true).unwrap());
    assert!(!store.record_feedback(&scopes(), &id, "one", false).unwrap());
    assert!(store.record_feedback(&scopes(), &id, "two", false).unwrap());
    assert!(store
        .memory_context(&scopes(), Some("unique"), None, 8)
        .unwrap()
        .is_empty());
    assert!(store.read(&id).unwrap().meta.last_verified_at.is_none());
    drop(store);
    std::fs::remove_file(root.path().join(".kode/index.sqlite")).unwrap();
    let mut store = MemoryStore::open(root.path()).unwrap();
    let status = store.fact_health(&id).unwrap();
    assert_eq!((status.useful_count, status.invalid_count), (1, 1));
    assert!(status.needs_review && status.last_used_at.is_some());
    assert!(!store.verify_fact(&id).unwrap().needs_review);
    assert_eq!(
        store
            .memory_context(&scopes(), None, None, 6)
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn replacement_is_rechecked_at_review_and_never_crosses_scopes() {
    let root = tempdir().unwrap();
    let mut store = MemoryStore::open(root.path()).unwrap();
    let old = store
        .write_for_test(
            "owner",
            None,
            Scope::Shared,
            "Legacy workflow",
            vec![],
            None,
        )
        .unwrap();
    let mut replace = |scope, body| {
        store.propose(
            "a",
            None,
            scope,
            body,
            vec![],
            Some(old.clone()),
            None,
            None,
            true,
            Some(Kind::Recipe),
            None,
        )
    };
    assert!(replace(Scope::Bot("bot".into()), "not in this scope").is_err());
    let a = accepted(replace(Scope::Shared, "candidate a").unwrap());
    let b = accepted(replace(Scope::Shared, "candidate b").unwrap());
    store.review(&a, Verdict::Approve).unwrap();
    assert!(store.review(&b, Verdict::Approve).is_err());
    assert!(store.read_pending(&b).is_ok());
    assert!(store.read(&old).unwrap().meta.deprecated);
    assert_eq!(
        store
            .agent_search(&scopes(), "candidate", None, 4)
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn startup_size_is_bounded_even_for_cjk_text_and_large_limits() {
    let root = tempdir().unwrap();
    let mut store = MemoryStore::open(root.path()).unwrap();
    for n in 0..24 {
        store
            .write_for_test(
                "owner",
                None,
                Scope::Shared,
                &format!("{} {n}", "界面".repeat(240)),
                vec![],
                None,
            )
            .unwrap();
    }
    let rows = store
        .memory_context(&scopes(), None, None, usize::MAX)
        .unwrap();
    assert!(!rows.is_empty() && rows.len() <= 8);
    assert!(
        rows.iter()
            .map(|r| r.snippet.len() + r.scope.len() + 64)
            .sum::<usize>()
            <= kode_memory::store::STARTUP_CONTEXT_BUDGET_BYTES
    );
}

#[test]
fn startup_limits_apply_after_scope_path_and_review_filtering() {
    let root = tempdir().unwrap();
    let mut store = MemoryStore::open(root.path()).unwrap();
    let general = store
        .write_for_test(
            "user",
            None,
            Scope::Shared,
            "General guidance",
            vec![],
            None,
        )
        .unwrap();
    for n in 0..26 {
        let id = store
            .write_for_test_full(
                "user",
                None,
                Scope::Shared,
                &format!("Rule {n}"),
                vec![],
                None,
                Kind::Invariant,
                None,
                vec![],
                vec![],
            )
            .unwrap();
        store
            .record_feedback(&scopes(), &id, "reviewer", false)
            .unwrap();
        store
            .write_for_test_full(
                "user",
                None,
                Scope::Shared,
                &format!("File rule {n}"),
                vec![],
                None,
                Kind::Invariant,
                None,
                vec!["mobile/**".into()],
                vec![],
            )
            .unwrap();
    }
    for path in [None, Some("desktop/main.rs")] {
        let hits = store.memory_context(&scopes(), None, path, 6).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, general);
    }
    let selected = store
        .memory_context(&scopes(), None, Some("mobile/main.dart"), 6)
        .unwrap();
    assert!(selected[0].snippet.contains("File rule"));
}

#[test]
fn report_after_verification_is_actionable_even_in_same_second_or_after_replay() {
    let root = tempdir().unwrap();
    let mut store = MemoryStore::open(root.path()).unwrap();
    let id = store
        .write_for_test(
            "user",
            None,
            Scope::Shared,
            "Check feedback ordering",
            vec![],
            None,
        )
        .unwrap();
    store.record_feedback(&scopes(), &id, "s1", false).unwrap();
    assert!(!store.verify_fact(&id).unwrap().needs_review);
    store.record_feedback(&scopes(), &id, "s2", false).unwrap();
    assert!(store.fact_health(&id).unwrap().needs_review);
    drop(store);
    std::fs::remove_file(root.path().join(".kode/index.sqlite")).unwrap();
    let mut store = MemoryStore::open(root.path()).unwrap();
    let status = store.fact_health(&id).unwrap();
    assert!(status.needs_review);
    assert_eq!(status.invalid_count, 2);
    assert!(!store.verify_fact(&id).unwrap().needs_review);
}
