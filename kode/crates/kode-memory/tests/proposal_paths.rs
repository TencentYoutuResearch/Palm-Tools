//! Path restrictions are part of proposal identity throughout owner review.
use kode_memory::{
    store::{ProposeResult, Verdict},
    Kind, MemoryStore, ProposalDetails, Scope,
};
use tempfile::tempdir;

const RULE: &str = "Always batch terminal updates before sending them to the renderer";
const NEAR: &str = "Always batch terminal updates before sending them to the renderer in a tab";

fn propose(
    store: &mut MemoryStore,
    author: &str,
    body: &str,
    paths: &[&str],
    replaces: Option<&str>,
    force: bool,
) -> ProposeResult {
    store
        .propose_with_details(
            author,
            Some(author),
            Scope::Project("desk".into()),
            body,
            vec![],
            replaces.map(String::from),
            None,
            None,
            force,
            None,
            None,
            ProposalDetails {
                applies_to: paths.iter().map(|p| p.to_string()).collect(),
                evidence: vec![format!("tests/{author}.rs")],
                ..Default::default()
            },
        )
        .unwrap()
}

fn accepted(result: ProposeResult) -> String {
    match result {
        ProposeResult::Accepted { id } => id,
        other => panic!("expected a new pending proposal, got {other:?}"),
    }
}

fn duplicate(result: ProposeResult, expected_id: &str, pending: bool) {
    let ProposeResult::Duplicate(info) = result else {
        panic!("expected duplicate, got {result:?}");
    };
    assert_eq!(info.existing_id, expected_id);
    assert_eq!(info.pending, pending);
    assert_eq!(info.candidates.len(), 1);
}

#[test]
fn separate_paths_keep_provenance_and_can_both_be_approved() {
    let root = tempdir().unwrap();
    let mut store = MemoryStore::open(root.path()).unwrap();
    let ui = accepted(propose(&mut store, "ui", RULE, &["ui/**"], None, false));
    let cli = accepted(propose(&mut store, "cli", RULE, &["cli/**"], None, false));
    assert_eq!(store.list_pending().unwrap().len(), 2);
    for (id, author) in [(&ui, "ui"), (&cli, "cli")] {
        let meta = store.read_pending(id).unwrap().meta;
        assert_eq!(meta.evidence, vec![format!("tests/{author}.rs")]);
        assert!(meta.contributors.is_empty());
        store.review(id, Verdict::Approve).unwrap();
    }
    let scopes = ["project:desk".into()];
    let hits = store
        .memory_context(&scopes, None, Some("ui/app.js"), 5)
        .unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].id, ui);
    // An unrestricted rule is a distinct proposal, even after both approvals.
    let general = accepted(propose(&mut store, "user", RULE, &[], None, false));
    store.review(&general, Verdict::Approve).unwrap();
}

#[test]
fn equivalent_globs_merge_only_matching_pending_evidence_and_block_exact_duplicates() {
    let root = tempdir().unwrap();
    let mut store = MemoryStore::open(root.path()).unwrap();
    let paths = &[r" src\** ", "docs/**", "src/**"];
    let id = accepted(propose(&mut store, "alice", RULE, paths, None, false));
    duplicate(
        propose(&mut store, "bob", RULE, &["docs/**", "src/**"], None, false),
        &id,
        true,
    );
    let meta = store.read_pending(&id).unwrap().meta;
    assert_eq!(meta.applies_to, ["docs/**", "src/**"]);
    assert_eq!(meta.contributors, ["bob"]);
    assert_eq!(meta.evidence, ["tests/alice.rs", "tests/bob.rs"]);
    store.review(&id, Verdict::Approve).unwrap();
    duplicate(
        propose(&mut store, "eve", RULE, paths, None, true),
        &id,
        false,
    );
    assert!(store.list_pending().unwrap().is_empty());
}

#[test]
fn path_only_replacement_retires_the_previous_fact_only_on_approval() {
    let root = tempdir().unwrap();
    let mut store = MemoryStore::open(root.path()).unwrap();
    let old = accepted(propose(&mut store, "a", RULE, &[], None, false));
    store.review(&old, Verdict::Approve).unwrap();
    let replacement = accepted(propose(
        &mut store,
        "a",
        RULE,
        &["ui/**"],
        Some(&old),
        false,
    ));
    assert!(!store.read(&old).unwrap().meta.deprecated);
    assert!(store.read(&replacement).is_err());
    store.review(&replacement, Verdict::Approve).unwrap();
    assert!(store.read(&old).unwrap().meta.deprecated);
    let meta = store.read(&replacement).unwrap().meta;
    assert_eq!(meta.applies_to, ["ui/**"]);
    assert_eq!(meta.supersedes.as_deref(), Some(old.as_str()));
}

#[test]
fn near_duplicates_and_legacy_paths_preserve_force_semantics() {
    let root = tempdir().unwrap();
    let mut store = MemoryStore::open(root.path()).unwrap();
    let legacy = store
        .write_for_test_full(
            "legacy",
            None,
            Scope::Project("desk".into()),
            RULE,
            vec![],
            None,
            Kind::Invariant,
            None,
            vec![r"src\**".into(), "docs/**".into()],
            vec![],
        )
        .unwrap();
    let paths = &["docs/**", "src/**"];
    duplicate(
        propose(&mut store, "a", RULE, paths, None, false),
        &legacy,
        false,
    );
    let other = accepted(propose(&mut store, "a", RULE, &["cli/**"], None, false));
    store.review(&other, Verdict::Approve).unwrap();
    duplicate(
        propose(&mut store, "a", NEAR, paths, None, false),
        &legacy,
        false,
    );
    accepted(propose(&mut store, "a", NEAR, paths, None, true));
    accepted(propose(&mut store, "a", NEAR, &["mobile/**"], None, false));
}
