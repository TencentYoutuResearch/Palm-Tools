use super::*;
use super::tests::{policy, session};

#[test]
fn defaults_match_the_requested_policy() {
    let p = policy();
    assert!(p.enabled);
    assert_eq!((p.idle_minutes, p.archive_retention_days, p.max_children, p.recent_days), (30, 30, 10, 7));
    assert_eq!(p.idle_timeout_ms(), 30 * MINUTE_MS);
    assert_eq!(p.archive_retention_ms(), 30 * DAY_MS);
    assert_eq!(p.recent_window_ms(), 7 * DAY_MS);
    p.validate().unwrap();
    assert!(Policy { idle_minutes: 0, ..p.clone() }.validate().is_err());
}

#[test]
fn maintenance_has_a_short_startup_delay_and_a_long_idle_backstop() {
    assert!(MAINTENANCE_DELAY.as_secs() <= 2);
    assert!((900..=1800).contains(&MAINTENANCE_INTERVAL.as_secs()));
}

#[tokio::test]
async fn archive_pair_rolls_back_on_stale_workspace_or_sql_failure() {
    let dir = tempfile::tempdir().unwrap();
    let ctx = crate::build_test_ctx(Default::default(), "archive-test".into());
    let hub = super::super::Hub::open(super::super::Config {
        node_id: "archive-test".into(),
        database: dir.path().join("backend.sqlite"),
        peers: vec![],
    }, &ctx).unwrap();
    let workspace = super::super::workspaces::ensure(&hub).unwrap();
    let revision = workspace["revision"].as_u64().unwrap();
    let mut value = workspace["value"].clone();
    value["global"]["archivedSessionIds"] = json!(["child"]);
    let before = hub.store.document(DOCUMENT).unwrap();
    let next = states_to_value(&BTreeMap::from([(
        "child".to_owned(),
        StateRow { visibility: Visibility::Archived, ..Default::default() },
    )]));
    let save = |expected| hub.store.save_documents([
        (DOCUMENT, before["revision"].as_u64().unwrap(), next.clone()),
        ("workspaces", expected, value.clone()),
    ]);
    assert!(save(revision + 1).unwrap_err().to_string().contains("configuration changed"));
    hub.store.db.lock().execute_batch(
        "CREATE TEMP TRIGGER reject_archive BEFORE UPDATE ON workbench_documents
         WHEN NEW.key='workspaces' BEGIN SELECT RAISE(ABORT,'injected archive failure'); END;",
    ).unwrap();
    assert!(save(revision).unwrap_err().to_string().contains("injected archive failure"));
    assert_eq!(hub.store.document(DOCUMENT).unwrap(), before);
    assert_eq!(hub.store.document("workspaces").unwrap(), workspace);
    hub.store.db.lock().execute_batch("DROP TRIGGER reject_archive").unwrap();
    save(revision).unwrap();
    assert_eq!(hub.store.document(DOCUMENT).unwrap()["value"]["sessions"]["child"]["state"], "archived");
    assert_eq!(hub.store.document("workspaces").unwrap()["value"]["global"]["archivedSessionIds"], json!(["child"]));
}

#[tokio::test]
async fn workspace_restore_clears_published_aliases_and_legacy_archive_membership() {
    let dir = tempfile::tempdir().unwrap();
    let config = || super::super::Config {
        node_id: "archive-alias-test".into(),
        database: dir.path().join("backend.sqlite"),
        peers: vec![],
    };
    let ctx = crate::build_test_ctx(Default::default(), "archive-alias-test".into());
    let hub = super::super::Hub::open_with_agent_home(config(), &ctx, dir.path().join("agent-home")).unwrap();
    let publication = serde_json::from_value(json!({
        "runtime": "dsh", "boot_id": "fixture",
        "sessions": [{"session_id": "child", "dto": {"native_thread_id": "native-child"}}],
    })).unwrap();
    let published = ctx.runtimes.publish(&ctx, publication).unwrap();
    let principal = format!("kode:runtime:gui:{}", published["sessions"][0]["id"].as_u64().unwrap());
    let start = super::super::workspaces::ensure(&hub).unwrap();
    let mut value = start["value"].clone();
    value["global"]["archivedSessionIds"] = json!(["child"]);
    value["global"]["workspaceIds"].as_array_mut().unwrap().push(json!("legacy"));
    value["tables"]["workspaces"]["legacy"] = json!({
        "path": dir.path(), "title": "Legacy fixture", "sessionIds": ["child"],
        "archivedSessionIds": [principal],
    });
    let archived = save_workspace_archive(&hub, start["revision"].as_u64().unwrap(), value).unwrap();
    let document = hub.store.document(DOCUMENT).unwrap();
    for id in ["child", "native-child", principal.as_str()] {
        assert_eq!(document["value"]["sessions"][id]["visibility"], "archived", "{id}");
    }
    let mut value = archived["value"].clone();
    value["global"]["archivedSessionIds"] = json!([]);
    save_workspace_archive(&hub, archived["revision"].as_u64().unwrap(), value).unwrap();
    drop(hub);
    drop(ctx);

    let ctx = crate::build_test_ctx(Default::default(), "archive-alias-test".into());
    let hub = super::super::Hub::open_with_agent_home(config(), &ctx, dir.path().join("agent-home")).unwrap();
    let workspaces = hub.store.document("workspaces").unwrap();
    assert_eq!(workspaces["value"]["tables"]["workspaces"]["legacy"]["archivedSessionIds"], json!([]));
    let archives = hub.reconcile_archive_visibility().unwrap();
    for id in ["child", "native-child", principal.as_str()] {
        assert!(!archives.ids.contains(id), "{id}");
    }
    let mut result = json!({"sessions":[{"runtime":"dsh","runtime_session_id":"child"}]});
    super::super::session_visibility::filter_archived(&mut result, &archives.ids);
    assert_eq!(result["sessions"].as_array().unwrap().len(), 1);
    drop(archives);

    let mut legacy = workspaces["value"].clone();
    legacy["tables"]["workspaces"]["legacy"]["archivedSessionIds"] = json!([principal]);
    hub.store.save_document("workspaces", workspaces["revision"].as_u64().unwrap(), legacy).unwrap();
    assert!(hub.reconcile_archive_visibility().unwrap().ids.contains(&principal));
    let command = serde_json::from_value(json!({"action":"restore-session","session_id":"child"})).unwrap();
    assert_eq!(super::super::workspaces::local(&hub, command).unwrap()["restored"], true);
    assert!(!hub.reconcile_archive_visibility().unwrap().ids.contains(&principal));
}

#[test]
fn idle_override_preserves_configuration_for_invalid_values() {
    assert_eq!(effective_idle_minutes(45, "10"), 10);
    for invalid in ["", "invalid", "0", "10081"] {
        assert_eq!(effective_idle_minutes(45, invalid), 45);
    }
}

#[test]
fn state_machine_separates_process_release_from_record_removal() {
    assert_eq!(transition(State::Active, State::Idle).unwrap(), State::Idle);
    assert_eq!(transition(State::Idle, State::Active).unwrap(), State::Active);
    assert_eq!(transition(State::Idle, State::Done).unwrap(), State::Done);
    assert_eq!(transition(State::Archived, State::Active).unwrap(), State::Active);
    assert_eq!(transition(State::Archived, State::Purged).unwrap(), State::Purged);
    assert!(transition(State::Active, State::Purged).is_err(), "records are not deleted without archiving");
    assert!(transition(State::Purged, State::Active).is_err());
}

#[test]
fn dry_run_does_not_change_state_and_lists_categories() {
    let now = 1_000_000;
    let mut old = session("old");
    old.updated_at = 10_000;
    let mut new = session("new");
    new.updated_at = 20_000;
    new.native_id = old.native_id.clone();
    old.native_id = new.native_id.clone();
    let sessions = vec![old, new];
    let planned = plan(&sessions, &policy(), now, Mode::DryRun);
    assert!(planned.counts.get("duplicate_gui").is_some());
    assert!(planned.actions.iter().any(|a| a.kind == ActionKind::Archive && a.alias_of.as_deref() == Some("new")));
    let empty = BTreeMap::new();
    assert_eq!(apply(&empty, &planned, now, Mode::DryRun).unwrap(), empty);
    let applied = apply(&empty, &planned, now, Mode::Apply).unwrap();
    assert_ne!(applied, empty, "an apply writes the state document");
    assert_eq!(applied["old"].state(), State::Archived);
    assert_eq!(applied["old"].alias_of.as_deref(), Some("new"));
}

#[test]
fn idle_timeout_releases_process_but_keeps_transcript_and_resumes() {
    let sessions = vec![session("a")];
    let now = 1_000 + DEFAULT_IDLE_MINUTES * MINUTE_MS;
    let early = plan(&sessions, &policy(), now - 1, Mode::Apply);
    assert!(!early.actions.iter().any(|a| a.kind == ActionKind::ReleaseProcess));
    let planned = plan(&sessions, &policy(), now, Mode::Apply);
    assert!(planned.actions.iter().any(|a| a.kind == ActionKind::ReleaseProcess));
    let states = apply(&BTreeMap::new(), &planned, now, Mode::Apply).unwrap();
    assert_eq!(states["a"].state(), State::Idle);
    let mut resumed = sessions[0].clone();
    resumed.state = State::Idle;
    assert_eq!(transition(resumed.state, State::Active).unwrap(), State::Active);
}

#[test]
fn execution_release_and_visibility_round_trip_independently() {
    let initial = state_document(&json!({
        "version": 1,
        "sessions": {"child": {"state": "active", "reactivated_at": 20}},
    }));
    let mut child = session("child");
    child.updated_at = 20;
    child.reactivated_at = Some(20);
    let now = 20 + DEFAULT_IDLE_MINUTES * MINUTE_MS;
    let planned = plan(&[child], &policy(), now, Mode::Apply);
    let released = apply(&initial, &planned, now, Mode::Apply).unwrap();
    assert_eq!(released["child"].execution, ExecutionState::Idle);
    assert_eq!(released["child"].visibility, Visibility::Visible);
    assert_eq!(released["child"].reactivated_at, Some(20));

    let mut archived = released;
    archived.get_mut("child").unwrap().visibility = Visibility::Archived;
    let document = states_to_value(&archived);
    assert_eq!(document["sessions"]["child"]["state"], "archived");
    assert_eq!(document["sessions"]["child"]["execution"], "idle");
    assert_eq!(state_document(&document), archived);
}

#[test]
fn exceptions_are_reminded_not_closed_or_archived() {
    let now = 1_000 + DEFAULT_IDLE_MINUTES * MINUTE_MS;
    let mut question = session("q");
    question.pending_question = true;
    let mut plan_pending = session("p");
    plan_pending.pending_plan = true;
    let mut dirty = session("d");
    dirty.worktree = Some(Worktree { path: "/tmp/wt".into(), state: WorktreeState::Dirty, dirty: true, unpushed: false });
    let mut unpushed = session("u");
    unpushed.worktree = Some(Worktree { path: "/tmp/wt2".into(), state: WorktreeState::Dirty, dirty: false, unpushed: true });
    let planned = plan(&[question, plan_pending, dirty, unpushed], &policy(), now, Mode::Apply);
    assert_eq!(planned.counts.get("protected"), Some(&4));
    assert!(!planned.actions.iter().any(|a| matches!(a.kind, ActionKind::ReleaseProcess | ActionKind::Archive)));
    assert!(planned.actions.iter().all(|a| a.kind == ActionKind::Remind));
}

#[test]
fn settled_worktree_lifecycles_are_not_treated_as_unmerged() {
    // `synced` (primary checkout has the work) and `clean` (nothing was
    // ever committed here) are the most settled values; the older merged*
    // values describe how the work got back into the base.
    for lifecycle in ["synced", "clean", "merged", "merged_pending_sync", "cleanable"] {
        let row = json!({"path":"/tmp/wt","lifecycle":lifecycle,"dirty":false,"dirty_count":0,"unpushed_count":0});
        let worktree = worktree_from_scan_row(&row);
        assert_eq!(worktree.state, WorktreeState::Merged, "{lifecycle}");
        assert!(worktree.merged(), "{lifecycle}");
        let mut parent = session("parent");
        parent.state = State::Archived;
        let mut child = session("child");
        child.parent_id = Some("parent".into());
        child.worktree = Some(worktree);
        let planned = plan(&[parent, child], &policy(), 1_000, Mode::Apply);
        assert!(planned.actions.iter().any(|a| a.kind == ActionKind::Archive && a.category == "cascade"), "{lifecycle}: {planned:?}");
        assert!(planned.actions.iter().any(|a| a.kind == ActionKind::CleanupWorktree), "{lifecycle}: {planned:?}");
        assert!(!planned.actions.iter().any(|a| a.kind == ActionKind::Remind), "{lifecycle} must not be protected: {planned:?}");
    }
    // Unfinished work and local changes still protect the session.
    for lifecycle in ["active", "pushed", "mr_open"] {
        let row = json!({"path":"/tmp/wt","lifecycle":lifecycle});
        assert_eq!(worktree_from_scan_row(&row).state, WorktreeState::Unmerged, "{lifecycle}");
    }
    for (field, value) in [("dirty", json!(true)), ("dirty_count", json!(2)), ("unpushed_count", json!(3))] {
        let row = json!({"path":"/tmp/wt","lifecycle":"synced", field: value});
        let worktree = worktree_from_scan_row(&row);
        assert_eq!(worktree.state, WorktreeState::Dirty, "{field}");
        assert!(!worktree.merged(), "{field}");
        let mut child = session("child");
        child.parent_id = Some("parent".into());
        child.worktree = Some(worktree);
        let mut parent = session("parent");
        parent.state = State::Archived;
        let planned = plan(&[parent, child], &policy(), 1_000, Mode::Apply);
        assert!(planned.actions.iter().any(|a| a.kind == ActionKind::Remind), "{field}: {planned:?}");
        assert!(!planned.actions.iter().any(|a| matches!(a.kind, ActionKind::Archive | ActionKind::CleanupWorktree)), "{field}: {planned:?}");
    }
}

#[test]
fn only_parent_archive_cascades_with_worktree_cleanup() {
    let mut parent = session("parent");
    parent.task_status = Some("done".into());
    let mut child = session("child");
    child.parent_id = Some("parent".into());
    child.worktree = Some(Worktree { path: "/tmp/merged".into(), state: WorktreeState::Merged, ..Default::default() });
    let mut grandchild = session("grandchild");
    grandchild.parent_id = Some("child".into());
    assert!(!has_work(&plan(&[parent.clone(), child.clone(), grandchild.clone()], &policy(), 1_000, Mode::Apply)));
    parent.state = State::Archived;
    let planned = plan(&[parent, child, grandchild], &policy(), 1_000, Mode::Apply);
    let archived: Vec<_> = planned.actions.iter().filter(|a| a.kind == ActionKind::Archive).collect();
    assert_eq!(archived.len(), 2, "parent archive cascades to nested children");
    assert!(planned.actions.iter().any(|a| a.kind == ActionKind::CleanupWorktree));
}

#[test]
fn parent_archive_cascades_children_reactivated_before_the_archive() {
    let mut parent = session("parent");
    parent.state = State::Archived;
    parent.state_changed_at = 2_000;
    let mut before = session("before");
    before.parent_id = Some("parent".into());
    before.reactivated_at = Some(1_500);
    let mut after = session("after");
    after.parent_id = Some("parent".into());
    after.reactivated_at = Some(2_500);
    let mut running = session("running");
    running.parent_id = Some("parent".into());
    running.reactivated_at = Some(1_500);
    running.busy = true;
    let planned = plan(&[parent, before, after, running], &policy(), 5_000, Mode::Apply);
    let cascaded: HashSet<_> = planned.actions.iter()
        .filter(|item| item.kind == ActionKind::Archive && item.category == "cascade")
        .map(|item| item.session_id.as_str())
        .collect();
    assert_eq!(cascaded, HashSet::from(["before"]), "{planned:?}");
    assert!(planned.actions.iter().any(|item| item.kind == ActionKind::Remind && item.session_id == "running"), "{planned:?}");
    assert!(!planned.actions.iter().any(|item| item.session_id == "after" && item.kind == ActionKind::Archive), "{planned:?}");
}

#[test]
fn concurrency_limit_queues_through_the_existing_dispatcher() {
    let parent = "parent";
    let mut sessions = vec![session("parent")];
    for i in 0..DEFAULT_MAX_CHILDREN {
        let mut child = session(&format!("c{i}"));
        child.parent_id = Some(parent.into());
        sessions.push(child);
    }
    assert_eq!(admit(&sessions, parent, &policy()), Admission::Queue);
    let planned = plan(&sessions, &policy(), 1_000, Mode::DryRun);
    assert_eq!(planned.counts.get("queued"), Some(&1));
    assert!(planned.actions.iter().any(|a| a.kind == ActionKind::QueueChild));
    sessions.pop();
    assert_eq!(admit(&sessions, parent, &policy()), Admission::Start);
    assert_eq!(admit(&sessions, parent, &Policy { enabled: false, ..policy() }), Admission::Start);
}

#[test]
fn purge_requires_explicit_flag_and_no_incomplete_children() {
    let now = 31 * DAY_MS;
    let mut archived = session("old");
    archived.state = State::Archived;
    archived.state_changed_at = 1_000;
    archived.online = false;
    let dry = plan(&[archived.clone()], &policy(), now, Mode::DryRun);
    assert!(dry.counts.get("purge_eligible").is_some());
    assert!(!dry.actions.iter().any(|a| a.kind == ActionKind::Purge));
    let applied = plan(&[archived.clone()], &policy(), now, Mode::Apply);
    assert!(!applied.actions.iter().any(|a| a.kind == ActionKind::Purge));
    let purged = plan(&[archived.clone()], &policy(), now, Mode::Purge);
    assert!(purged.actions.iter().any(|a| a.kind == ActionKind::Purge));
    let states = apply(&BTreeMap::from([("old".into(), StateRow { reactivated_at: None, visibility: Visibility::Archived, state_changed_at: 1_000, alias_of: None, ..Default::default() })]), &purged, now, Mode::Purge).unwrap();
    assert_eq!(states["old"].state(), State::Purged);
    let mut child = session("child");
    child.parent_id = Some("old".into());
    let blocked = plan(&[archived, child], &policy(), now, Mode::Purge);
    assert!(!blocked.actions.iter().any(|a| a.kind == ActionKind::Purge), "incomplete child protects the record");
}

#[test]
fn stale_finished_sessions_archive_but_never_delete() {
    let now = 40 * DAY_MS;
    let mut stale = session("stale");
    stale.state = State::Done;
    stale.online = false;
    stale.updated_at = 1_000;
    let mut fresh = session("fresh");
    fresh.state = State::Done;
    fresh.online = false;
    fresh.updated_at = now - DAY_MS;
    let planned = plan(&[stale, fresh], &policy(), now, Mode::Apply);
    assert_eq!(planned.counts.get("stale_archive"), Some(&1));
    assert_eq!(planned.actions.iter().filter(|a| a.kind == ActionKind::Archive).count(), 1);
    assert!(!planned.actions.iter().any(|a| a.kind == ActionKind::Purge));
    let states = apply(&BTreeMap::new(), &planned, now, Mode::Apply).unwrap();
    assert_eq!(states["stale"].state(), State::Archived);
    assert!(!states.contains_key("fresh"));
}

#[test]
fn master_switch_disables_all_automatic_actions() {
    let now = 1_000 + 60 * MINUTE_MS;
    let a = session("a");
    let mut b = session("b");
    b.native_id = a.native_id.clone();
    b.updated_at = 2_000;
    let planned = plan(&[a, b], &Policy { enabled: false, ..policy() }, now, Mode::Apply);
    assert!(planned.actions.is_empty());
    assert!(planned.counts.is_empty());
    assert!(apply(&BTreeMap::new(), &planned, now, Mode::Apply).unwrap().is_empty());
}

#[test]
fn tree_folds_children_hides_archived_and_applies_recent_window() {
    let now = 8 * DAY_MS;
    let mut parent = session("parent");
    parent.online = true;
    let mut child = session("child");
    child.parent_id = Some("parent".into());
    let mut old = session("old");
    old.online = false;
    old.updated_at = 1_000;
    let mut archived = session("archived");
    archived.state = State::Archived;
    archived.online = false;
    archived.parent_id = Some("parent".into());
    let view = tree(&[parent, child, old, archived], &policy(), now);
    assert_eq!(view.roots.len(), 1, "only online/recent roots");
    assert_eq!(view.roots[0].children.len(), 1);
    assert_eq!(view.roots[0].children[0].id, "child");
    assert_eq!(view.folded_children, 1);
    assert_eq!(view.archived.len(), 1);
    assert_eq!(view.archived[0].id, "archived");
    assert_eq!(view.total, 4);
}

#[test]
fn archived_owner_alone_schedules_worktree_cleanup() {
    let mut owner = session("settled");
    owner.state = State::Archived;
    owner.worktree = Some(Worktree { path: "/fixture/merged".into(), state: WorktreeState::Merged, ..Default::default() });
    let planned = plan(&[owner], &policy(), 1_000, Mode::Apply);
    assert!(has_work(&planned));
    assert_eq!(planned.actions[0].kind, ActionKind::CleanupWorktree);
}
