//! Shared session lifecycle policy. The decision core is pure so the GUI, dsh
//! and every remote node use the same tree, archive and prune rules; only the
//! owner-side HTTP handlers mutate durable state.
//!
//! Two distinct operations are deliberately kept apart: `ReleaseProcess` stops
//! the agent while keeping the transcript (idle → resumable), whereas `Purge`
//! removes the record after the archive retention period. Archiving only hides
//! a session from the default list; archived sessions remain queryable and can
//! be restored.
use anyhow::{bail, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};

mod owner;
mod policy;

pub use owner::*;
pub use policy::*;

#[cfg(test)]
mod policy_tests;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum ExecutionState {
    #[default]
    Active,
    Idle,
    Done,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Visibility {
    #[default]
    Visible,
    Archived,
    Purged,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(from = "StoredStateRow", into = "StoredStateRow")]
pub struct StateRow {
    execution: ExecutionState,
    visibility: Visibility,
    pub reactivated_at: Option<u64>,
    pub state_changed_at: u64,
    pub alias_of: Option<String>,
}

// Keep the existing state field as a projection for older document readers.
// For version-one rows it also supplies the initial values for the two axes.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
struct StoredStateRow {
    state: State,
    execution: Option<ExecutionState>,
    visibility: Option<Visibility>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reactivated_at: Option<u64>,
    state_changed_at: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    alias_of: Option<String>,
}

impl From<StoredStateRow> for StateRow {
    fn from(row: StoredStateRow) -> Self {
        Self {
            execution: row.execution.unwrap_or(match row.state {
                State::Idle => ExecutionState::Idle,
                State::Done => ExecutionState::Done,
                _ => ExecutionState::Active,
            }),
            visibility: row.visibility.unwrap_or(match row.state {
                State::Archived => Visibility::Archived,
                State::Purged => Visibility::Purged,
                _ => Visibility::Visible,
            }),
            reactivated_at: row.reactivated_at,
            state_changed_at: row.state_changed_at,
            alias_of: row.alias_of,
        }
    }
}

impl From<StateRow> for StoredStateRow {
    fn from(row: StateRow) -> Self {
        Self {
            state: row.state(),
            execution: Some(row.execution),
            visibility: Some(row.visibility),
            reactivated_at: row.reactivated_at,
            state_changed_at: row.state_changed_at,
            alias_of: row.alias_of,
        }
    }
}

impl StateRow {
    pub(super) fn state(&self) -> State {
        match (self.visibility, self.execution) {
            (Visibility::Archived, _) => State::Archived,
            (Visibility::Purged, _) => State::Purged,
            (Visibility::Visible, ExecutionState::Active) => State::Active,
            (Visibility::Visible, ExecutionState::Idle) => State::Idle,
            (Visibility::Visible, ExecutionState::Done) => State::Done,
        }
    }
}

pub fn state_document(value: &Value) -> BTreeMap<String, StateRow> {
    value["sessions"]
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(id, row)| serde_json::from_value::<StateRow>(row.clone()).ok().map(|row| (id.clone(), row)))
        .collect()
}
pub fn states_to_value(states: &BTreeMap<String, StateRow>) -> Value {
    json!({"version":2,"sessions":states})
}

fn effective_state(stored: Option<&StateRow>, archived: bool, fallback: State) -> (State, Option<u64>) {
    let state = stored.map_or(fallback, |row| row.state());
    if archived && !matches!(state, State::Purged | State::Archived) {
        // The archive index carries no timestamp for the retention calculation.
        return (State::Archived, None);
    }
    (state, stored.map(|row| row.state_changed_at))
}

fn runtime_busy(dto: &Value) -> bool {
    matches!(dto["status"].as_str(), Some("busy" | "starting"))
}

fn runtime_aliases(dto: &Value) -> impl Iterator<Item = &str> {
    ["runtime_session_id", "session_uuid"]
        .into_iter()
        .filter_map(|key| dto[key].as_str())
        .filter(|id| !id.is_empty())
}

/// Apply the actions of a plan to the lifecycle document. Only archive/release
/// happen by default; `Mode::Purge` is required for record removal. Returns the
/// new document (the caller performs the revision-CAS save).
pub fn apply(
    states: &BTreeMap<String, StateRow>,
    planned: &Plan,
    now: u64,
    mode: Mode,
) -> Result<BTreeMap<String, StateRow>> {
    if !mode.writes() {
        return Ok(states.clone());
    }
    let mut next = states.clone();
    for item in &planned.actions {
        let row = next.get(&item.session_id).cloned().unwrap_or_default();
        let mut updated = row.clone();
        match item.kind {
            ActionKind::ReleaseProcess if row.visibility == Visibility::Visible && row.execution == ExecutionState::Active => {
                updated.execution = ExecutionState::Idle;
            }
            ActionKind::Archive if row.visibility == Visibility::Visible => {
                updated.visibility = Visibility::Archived;
                updated.alias_of.clone_from(&item.alias_of);
            }
            ActionKind::Purge if mode.purges() && row.visibility == Visibility::Archived => {
                updated.visibility = Visibility::Purged;
                updated.alias_of.clone_from(&item.alias_of);
            }
            _ => continue,
        }
        if updated != row {
            updated.state_changed_at = now;
            next.insert(item.session_id.clone(), updated);
        }
    }
    Ok(next)
}

/// Build the input rows from the runtime/messaging directory plus the lifecycle
/// document and the session tree. Kept here so every node sees the same fields.
pub fn sessions_from_directory<'a>(
    runtime_sessions: impl IntoIterator<Item = &'a Value>,
    states: &BTreeMap<String, StateRow>,
    links: &Value,
    archived_ids: &[String],
    now: u64,
) -> Vec<Session> {
    let archived: HashSet<&str> = archived_ids.iter().map(String::as_str).collect();
    let links = &links["links"];
    runtime_sessions
        .into_iter()
        .filter_map(|row| {
            let dto = &row["dto"];
            let id = row["local_id"].as_u64().or_else(|| dto["id"].as_u64())?;
            if id == 0 {
                return None;
            }
            let principal = format!("kode:runtime:gui:{id}");
            let id = id.to_string();
            let link = links.get(&principal).or_else(|| links.get(&id));
            let stored = states.get(&principal).or_else(|| states.get(&id));
            let is_archived = archived.contains(principal.as_str())
                || archived.contains(id.as_str())
                || runtime_aliases(dto).any(|alias| archived.contains(alias));
            let online = dto["owner_alive"] == true && dto["status"] != "exited";
            let fallback = if dto["status"] == "exited" { State::Done } else { State::Active };
            let (state, state_changed_at) = effective_state(stored, is_archived, fallback);
            let updated_at = dto["updated_at"].as_u64().unwrap_or(now);
            Some(Session {
                id: principal.clone(),
                title: dto["title"].as_str().unwrap_or_default().into(),
                runtime: dto["runtime"].as_str().unwrap_or("kode").into(),
                backend: dto["backend_key"].as_str().unwrap_or_default().into(),
                cwd: dto["cwd"].as_str().unwrap_or_default().into(),
                native_id: dto["session_uuid"].as_str()
                    .or_else(|| dto["runtime_session_id"].as_str())
                    .unwrap_or_default().into(),
                online: online && !matches!(state, State::Archived | State::Purged),
                busy: runtime_busy(dto),
                updated_at,
                state,
                state_changed_at: state_changed_at.unwrap_or(if state == State::Done { updated_at } else { now }),
                reactivated_at: stored.and_then(|row| row.reactivated_at),
                parent_id: link.and_then(|l| l["parent"].as_str()).map(str::to_owned),
                child_kind: link.and_then(|l| l["kind"].as_str()).map(str::to_owned),
                ..Default::default()
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    pub(super) fn session(id: &str) -> Session {
        Session {
            id: id.into(),
            title: "Commit Code".into(),
            runtime: "kode".into(),
            backend: "codex".into(),
            cwd: "/tmp/example".into(),
            native_id: format!("native-{id}"),
            online: true,
            updated_at: 1_000,
            state: State::Active,
            state_changed_at: 1_000,
            ..Default::default()
        }
    }
    pub(super) fn policy() -> Policy { Policy::default() }

    #[tokio::test]
    async fn creation_admission_counts_only_live_children_of_this_parent() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        let hub = super::super::Hub::open(
            super::super::Config {
                node_id: "admission-test".into(),
                database: dir.path().join("backend.sqlite"),
                peers: vec![],
            },
            &ctx,
        )
        .unwrap();
        let register = |id: &str| hub.store.register(super::super::model::RegisterRequest {
            session_id: id.into(), title: "child".into(), runtime: "kode".into(), owner_token: None,
        });
        let mut links = serde_json::Map::new();
        for i in 0..DEFAULT_MAX_CHILDREN {
            let id = format!("child-{i}");
            register(&id).unwrap();
            links.insert(id, json!({"parent":"parent","kind":"subtask","title":"child"}));
        }
        register("other-parent-child").unwrap();
        links.insert("other-parent-child".into(), json!({"parent":"other","kind":"subtask"}));
        let doc = hub.store.document("session-tree").unwrap();
        hub.store.save_document("session-tree", doc["revision"].as_u64().unwrap(), json!({"version":1,"links":links})).unwrap();
        let (_, admission) = admission_for_parent(&hub, "parent");
        assert_eq!(admission, Admission::Queue, "the eleventh child queues");
        assert_eq!(admission_for_parent(&hub, "other").1, Admission::Start);
        let doc = hub.store.document(DOCUMENT).unwrap();
        hub.store.save_document(DOCUMENT, doc["revision"].as_u64().unwrap(), states_to_value(&BTreeMap::from([
            ("child-0".into(), StateRow { reactivated_at: None, visibility: Visibility::Archived, state_changed_at: 1, alias_of: None, ..Default::default() }),
        ]))).unwrap();
        assert_eq!(admission_for_parent(&hub, "parent").1, Admission::Start, "an archived child frees a slot");
    }

    #[tokio::test]
    async fn background_pass_writes_nothing_without_work() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        let hub = super::super::Hub::open(
            super::super::Config {
                node_id: "maintain-test".into(),
                database: dir.path().join("backend.sqlite"),
                peers: vec![],
            },
            &ctx,
        )
        .unwrap();
        assert!(maintain(&hub).unwrap().is_none());
        assert_eq!(hub.store.document(DOCUMENT).unwrap()["revision"], 0);
    }

    #[tokio::test]
    async fn idle_inventory_protects_pending_dsh_sessions_without_gui_registration() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        let hub = super::super::Hub::open(super::super::Config {
            node_id: "pending-idle-test".into(),
            database: dir.path().join("backend.sqlite"),
            peers: vec![],
        }, &ctx).unwrap();
        hub.store.register(super::super::model::RegisterRequest {
            session_id: "plan".into(),
            title: "Plan".into(),
            runtime: "dsh".into(),
            owner_token: None,
        }).unwrap();
        ctx.runtimes.publish(&ctx, serde_json::from_value(json!({
            "runtime": "dsh", "boot_id": "fixture",
            "sessions": [
                {"session_id": "question", "dto": {"status": "idle"},
                    "events": [{"key": "q", "kind": "ask_user_question", "payload": {}}]},
                {"session_id": "plan", "dto": {"status": "idle"},
                    "events": [{"key": "p", "kind": "plan_proposed", "payload": {}}]}
            ]
        })).unwrap()).unwrap();
        let now = crate::now_ms() + 30 * MINUTE_MS;
        let snapshot = snapshot(&hub, now).unwrap();
        let registered = snapshot.sessions.iter().find(|row| row.id == "plan").unwrap();
        assert!(registered.pending_plan);
        let runtime_only = snapshot.sessions.iter().find(|row| row.native_id == "question").unwrap();
        assert!(runtime_only.pending_question);
        let planned = plan(&snapshot.sessions, &policy(), now, Mode::Apply);
        assert!(!has_work(&planned), "{planned:?}");
    }

    #[test]
    fn only_archive_and_release_count_as_background_work() {
        let mut planned = plan(&[], &policy(), 1_000, Mode::DryRun);
        assert!(!has_work(&planned));
        planned.actions.push(action(ActionKind::Remind, "protected", "s", "pending"));
        assert!(!has_work(&planned), "a reminder alone writes nothing");
        planned.actions.push(action(ActionKind::Archive, "stale_archive", "s", "old"));
        assert!(has_work(&planned));
    }

    #[test]
    fn directory_rows_are_read_by_the_same_shape_on_every_node() {
        let rows = vec![json!({"local_id":42,"dto":{"runtime":"gui","status":"idle","title":"Commit Code","backend_key":"codex","cwd":"/tmp/example","session_uuid":"uuid-42","owner_alive":true}})];
        let links = json!({"links":{"kode:runtime:gui:42":{"parent":"session-root","kind":"subtask"}}});
        let sessions = sessions_from_directory(&rows, &BTreeMap::new(), &links, &[], 1_000);
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].id, "kode:runtime:gui:42");
        assert_eq!(sessions[0].native_id, "uuid-42");
        assert_eq!(sessions[0].parent_id.as_deref(), Some("session-root"));
    }

    #[test]
    fn directory_archive_aliases_take_precedence_over_done() {
        let rows = [json!({"local_id":42,"dto":{
            "runtime":"dsh", "runtime_session_id":"dsh-id", "session_uuid":"uuid",
            "status":"exited", "owner_alive":true
        }})];
        for alias in ["dsh-id", "uuid"] {
            let archived = [alias.to_owned()];
            for (stored, expected) in [(State::Done, State::Archived), (State::Purged, State::Purged)] {
                let states = BTreeMap::from([("kode:runtime:gui:42".into(), StateRow::from(StoredStateRow {
                    state: stored,
                    state_changed_at: 1,
                    ..Default::default()
                }))]);
                let sessions = sessions_from_directory(&rows, &states, &Value::Null, &archived, 100_000);
                assert_eq!(sessions[0].state, expected, "archive alias {alias}");
                assert!(!sessions[0].online);
                if expected == State::Archived {
                    assert_eq!(sessions[0].state_changed_at, 100_000);
                    let restored = sessions_from_directory(&rows, &states, &Value::Null, &[], 100_000);
                    assert_eq!(restored[0].state, State::Done);
                }
            }
        }
    }

    #[tokio::test]
    async fn snapshot_dedupes_runtime_aliases_and_separates_archived_children() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        let hub = super::super::Hub::open_with_agent_home(
            super::super::Config {
                node_id: "archive-snapshot-test".into(),
                database: dir.path().join("backend.sqlite"),
                peers: vec![],
            },
            &ctx,
            dir.path().join("agent-home"),
        ).unwrap();
        for id in ["parent", "registered-dsh", "registered-uuid", "registered-purged"] {
            hub.store.register(super::super::model::RegisterRequest {
                session_id: id.into(), title: id.into(), runtime: "dsh".into(), owner_token: None,
            }).unwrap();
        }
        hub.store.save_document(DOCUMENT, 0, states_to_value(&BTreeMap::from([
            ("registered-dsh".into(), StateRow { execution: ExecutionState::Done, ..Default::default() }),
            ("registered-uuid".into(), StateRow { execution: ExecutionState::Done, ..Default::default() }),
            ("registered-purged".into(), StateRow { visibility: Visibility::Purged, ..Default::default() }),
        ]))).unwrap();
        hub.store.save_document("session-tree", 0, json!({"version":1,"links":{
            "registered-dsh":{"parent":"parent","kind":"helper"},
            "registered-uuid":{"parent":"parent","kind":"helper"}
        }})).unwrap();
        let published = ctx.runtimes.publish(&ctx, serde_json::from_value(json!({
            "runtime":"dsh","boot_id":"fixture","sessions":[
                {"session_id":"registered-dsh","dto":{"status":"exited","session_uuid":"archive-by-uuid"}},
                {"session_id":"archive-by-dsh","dto":{"status":"exited","session_uuid":"registered-uuid"}},
                {"session_id":"only-projection","dto":{"status":"exited","session_uuid":"archive-only"}},
                {"session_id":"ordinary-projection","dto":{"status":"idle"}},
                {"session_id":"aliased-projection","dto":{"status":"idle","session_uuid":"aliased-uuid"}}
            ]
        })).unwrap()).unwrap();
        let projection_id = |index: usize| format!("kode:runtime:gui:{}", published["sessions"][index]["id"]);
        let now = crate::now_ms();
        let workspaces = super::super::workspaces::ensure(&hub).unwrap();
        let mut value = workspaces["value"].clone();
        value["global"]["archivedSessionIds"] = json!([
            "archive-by-uuid", "archive-by-dsh", "archive-only", "registered-purged"
        ]);
        let saved = hub.store.save_document("workspaces", workspaces["revision"].as_u64().unwrap(), value.clone()).unwrap();

        let snapshot = read_snapshot(&hub, now, false).unwrap();
        assert_eq!(snapshot.sessions.len(), 7);
        let session = |id: &str| snapshot.sessions.iter().find(|row| row.id == id).unwrap();
        assert_eq!(session("registered-dsh").state, State::Archived);
        assert_eq!(session("registered-uuid").state, State::Archived);
        assert_eq!(session("registered-purged").state, State::Purged);
        assert!(!session("registered-dsh").online);
        let archived = inventory_tree(&hub, now).unwrap();
        let ids = |rows: &[TreeNode]| rows.iter().map(|row| row.id.clone()).collect::<HashSet<_>>();
        assert_eq!(ids(&archived.roots), HashSet::from(["parent".to_owned(), projection_id(3), projection_id(4)]));
        assert_eq!(ids(&archived.archived), HashSet::from([
            "registered-dsh".to_owned(), "registered-uuid".to_owned(), projection_id(2)
        ]));
        assert!(archived.roots.iter().all(|row| row.children.is_empty()));
        assert_eq!(archived.folded_children, 0);

        value["global"]["archivedSessionIds"] = json!([]);
        hub.store.save_document("workspaces", saved["revision"].as_u64().unwrap(), value).unwrap();
        hub.store.register(super::super::model::RegisterRequest {
            session_id: "aliased-uuid".into(), title: "Aliased".into(), runtime: "dsh".into(), owner_token: None,
        }).unwrap();
        let restored = inventory_tree(&hub, now).unwrap();
        let parent = restored.roots.iter().find(|row| row.id == "parent").unwrap();
        assert!(restored.archived.is_empty());
        assert_eq!(restored.folded_children, 2);
        assert_eq!(ids(&parent.children), HashSet::from(["registered-dsh".into(), "registered-uuid".into()]));
        assert!(parent.children.iter().all(|row| row.state == State::Done && row.online));
        assert!(restored.roots.iter().any(|row| row.id == "aliased-uuid"));
        assert!(!restored.roots.iter().any(|row| row.id == projection_id(4)));

        let effects = [json!({"kind":"release_process","session_id":"aliased-uuid"})];
        let (released, ()) = tokio::join!(release_processes(&ctx, &effects), async {
            tokio::time::timeout(std::time::Duration::from_secs(2), async {
                loop {
                    let claimed = ctx.runtimes.claim("dsh", "fixture").unwrap();
                    if let Some(command) = claimed["commands"].as_array().unwrap().first() {
                        assert_eq!(command["session_id"], "aliased-projection");
                        assert_eq!(command["kind"], "release");
                        ctx.runtimes.settle("dsh", "fixture", command["id"].as_str().unwrap(),
                            json!({"value":{"accepted":true}})).unwrap();
                        break;
                    }
                    tokio::task::yield_now().await;
                }
            }).await.unwrap();
        });
        assert_eq!(released[0]["released"], true);
    }

    #[test]
    fn bot_main_sessions_are_exempt_from_release_archive_and_purge() {
        let now = 40 * DAY_MS;
        let mut idle_main = session("bot-idle");
        idle_main.bot_main = true;
        idle_main.online = true;
        idle_main.state = State::Active;
        idle_main.updated_at = 1_000;
        let release_at = idle_main.updated_at + 30 * MINUTE_MS;
        let ordinary = session("ordinary");
        let at_timeout = plan(&[idle_main.clone(), ordinary], &policy(), release_at, Mode::Apply);
        assert_eq!(at_timeout.counts.get("idle_release"), Some(&1));
        assert!(at_timeout.actions.iter().all(|action| action.session_id == "ordinary"));

        let mut done_main = session("bot-done");
        done_main.bot_main = true;
        done_main.online = false;
        done_main.state = State::Done;
        done_main.updated_at = 1_000;
        done_main.task_status = Some("done".into());

        let mut dup_main = session("bot-dup");
        dup_main.bot_main = true;
        dup_main.native_id = idle_main.native_id.clone();

        let mut archived_main = session("bot-archived");
        archived_main.bot_main = true;
        archived_main.state = State::Archived;
        archived_main.state_changed_at = 1_000;

        let planned = plan(&[idle_main, done_main, dup_main, archived_main], &policy(), now, Mode::Purge);
        assert!(planned.actions.is_empty(), "bot main sessions must not generate lifecycle actions: {:?}", planned.actions);
    }

    #[tokio::test]
    async fn done_sessions_release_their_process_without_an_idle_timeout() {
        let now = 1_000;
        let mut done = session("done");
        done.state = State::Done;
        let planned = plan(&[done.clone()], &policy(), now, Mode::Apply);
        assert_eq!(planned.counts.get("done_release"), Some(&1), "{planned:?}");
        assert!(planned.actions.iter().any(|a| a.kind == ActionKind::ReleaseProcess));
        let states = BTreeMap::from([("done".into(), StateRow { reactivated_at: None, execution: ExecutionState::Done, state_changed_at: now, alias_of: None, ..Default::default() })]);
        assert_eq!(apply(&states, &planned, now, Mode::Apply).unwrap(), states, "releasing a done session keeps its state");
        assert!(has_work(&planned));
    }

    #[tokio::test]
    async fn mark_done_never_resurrects_archived_records() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        let hub = super::super::Hub::open(super::super::Config {
            node_id: "mark-done-test".into(), database: dir.path().join("backend.sqlite"), peers: vec![],
        }, &ctx).unwrap();
        let document = hub.store.document(DOCUMENT).unwrap();
        hub.store.save_document(DOCUMENT, document["revision"].as_u64().unwrap(), states_to_value(&BTreeMap::from([
            ("archived".into(), StateRow { reactivated_at: None, visibility: Visibility::Archived, state_changed_at: 1, alias_of: Some("keeper".into()), ..Default::default() }),
        ]))).unwrap();
        assert!(!mark_done(&hub, &["archived".into()]).unwrap());
        let revision = hub.store.document(DOCUMENT).unwrap()["revision"].as_u64().unwrap();
        assert!(!mark_done(&hub, &["archived".into()]).unwrap(), "idempotent for an archived record");
        assert_eq!(hub.store.document(DOCUMENT).unwrap()["revision"].as_u64().unwrap(), revision);
        let states = state_document(&hub.store.document(DOCUMENT).unwrap()["value"]);
        assert_eq!(states["archived"].state(), State::Archived, "archived rows must not become active again");
        assert_eq!(states["archived"].alias_of.as_deref(), Some("keeper"));
        assert!(mark_done(&hub, &["active".into()]).unwrap(), "an unfinished session can be marked done");
        assert_eq!(state_document(&hub.store.document(DOCUMENT).unwrap()["value"])["active"].state(), State::Done);
    }

    #[tokio::test]
    async fn reused_child_completion_releases_on_turn_wake_without_retiring() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        let hub = super::super::Hub::open(super::super::Config {
            node_id: "completion-test".into(), database: dir.path().join("backend.sqlite"), peers: vec![],
        }, &ctx).unwrap();
        let register = |id: &str| hub.store.register(super::super::model::RegisterRequest {
            session_id: id.into(), title: id.into(), runtime: "dsh".into(), owner_token: None,
        });
        register("parent").unwrap();
        let child_token = register("child").unwrap().owner_token;
        let tree = hub.store.document("session-tree").unwrap();
        hub.store.save_document("session-tree", tree["revision"].as_u64().unwrap(),
            json!({"version":1,"links":{"child":{"parent":"parent","kind":"helper","title":"调研","created":1}}})).unwrap();
        save_test_task(&hub, "previous-assignment", "done", crate::now_ms().saturating_sub(1_000));
        assert!(mark_done(&hub, &["child".into()]).unwrap());
        let address = |id: &str| super::super::model::Address { node_id: hub.node_id().into(), session_id: id.into() };
        let assignment = hub.send("parent", super::super::model::SendRequest {
            relation: None,
            source: None, target: address("child"), content: "请调研".into(), title: None,
            idempotency_key: "assign-1".into(), in_reply_to: None, interrupt: false, ttl_seconds: 86400,
        }).unwrap();
        assert_eq!(hub.claim("child").unwrap().len(), 1);
        hub.settle("child", &assignment.id, super::super::model::Status::Accepted, None).unwrap();
        let wake_at = state_document(&hub.store.document(DOCUMENT).unwrap()["value"])["child"].reactivated_at;
        assert!(wake_at.is_some(), "assignment reactivates the child");
        let publish = |status, key| ctx.runtimes.publish(&ctx, serde_json::from_value(json!({
            "runtime":"dsh","boot_id":"fixture","sessions":[
                {"session_id":"child","dto":{"status":status},"events":[
                    {"key":key,"kind":"session.status","payload":{"status":status}}
                ]}
            ]
        })).unwrap()).unwrap();
        hub.ext.store.set_state("runtime_cursor", &json!(ctx.runtimes.latest_event())).unwrap();
        publish("busy", "busy");
        let content = "\u{72b6}\u{6001}\u{ff1a}\u{5b8c}\u{6210}\nThe change was merged.";
        assert!(!mark_done_on_completion(&hub, "child", "Status: blocked", Some(&assignment.id)).unwrap());
        assert!(!mark_done_on_completion(&hub, "unknown", content, Some(&assignment.id)).unwrap());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/api/v1/messaging/messages", listener.local_addr().unwrap());
        let router = super::super::api::router(hub.clone());
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let reply = json!({
            "target": address("parent"), "content": content, "idempotency_key": "reply-1",
            "in_reply_to": assignment.id, "interrupt": false, "ttl_seconds": 86400
        });
        let client = reqwest::Client::builder().timeout(std::time::Duration::from_secs(30)).build().unwrap();
        let send = || client.post(&url).bearer_auth(&child_token).json(&reply).send();
        send().await.unwrap().error_for_status().unwrap();
        let document = hub.store.document(DOCUMENT).unwrap();
        let states = state_document(&document["value"]);
        assert_eq!(states["child"].state(), State::Done);
        assert_eq!(states["child"].reactivated_at, wake_at);
        send().await.unwrap().error_for_status().unwrap();
        assert_eq!(hub.store.document(DOCUMENT).unwrap(), document);
        server.abort();
        let replies = hub.claim("parent").unwrap();
        assert_eq!(replies.len(), 1);
        hub.settle("parent", &replies[0].id, super::super::model::Status::Accepted, None).unwrap();
        let workspace = super::super::workspaces::ensure(&hub).unwrap();
        let mut wake = hub.store.lifecycle_wake.subscribe();
        super::super::ext::spawn_projector(hub.clone());
        let published = publish("idle", "idle");
        tokio::time::timeout(std::time::Duration::from_secs(5), wake.changed())
            .await.expect("terminal turn wakes maintenance").unwrap();
        let id = published["sessions"][0]["id"].as_u64().unwrap();
        assert_eq!(hub.ext.store.last_session_lifecycle(id).unwrap().unwrap().0, "session.turn_completed");
        let result = maintain(&hub).unwrap().unwrap();
        assert_eq!(result["actions"].as_array().unwrap().len(), 1, "{result}");
        assert_eq!(result["actions"][0]["category"], "done_release", "{result}");
        assert_eq!(result["effects"][0]["kind"], "release_process", "{result}");
        assert_eq!(hub.store.document("workspaces").unwrap(), workspace);
        drop(hub.reconcile_archive_visibility().unwrap());
        assert!(ctx.runtimes.events_after(0, 500).unwrap().iter().all(|event| {
            event.session_id != id || event.r#type != "session.exited"
        }));
    }

    #[test]
    fn reused_child_archives_at_the_completion_retention_boundary() {
        let mut child = session("child");
        child.state = State::Done;
        child.online = false;
        child.task_status = Some("done".into());
        child.task_closed_at = Some(child.updated_at);
        child.reactivated_at = Some(child.updated_at + DAY_MS);
        child.state_changed_at = child.updated_at + 2 * DAY_MS;
        let deadline = child.state_changed_at + 30 * DAY_MS;
        assert!(!has_work(&plan(&[child.clone()], &policy(), deadline - 1, Mode::Apply)));
        let planned = plan(&[child], &policy(), deadline, Mode::Apply);
        assert_eq!(planned.actions.len(), 1);
        assert_eq!(planned.actions[0].category, "stale_archive");
    }

    #[tokio::test]
    async fn finished_board_task_releases_its_child_without_archiving() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        let hub = super::super::Hub::open(super::super::Config {
            node_id: "task-done-test".into(), database: dir.path().join("backend.sqlite"), peers: vec![],
        }, &ctx).unwrap();
        let bots = hub.store.document("bots").unwrap();
        hub.store.save_document("bots", bots["revision"].as_u64().unwrap(), json!({
            "bots": [{"id":"bot_pm","name":"PM","backend_key":"tclaude","main_session":{"runtime":"dsh","session_id":"parent"}}]
        })).unwrap();
        for id in ["parent", "child"] {
            hub.store.register(super::super::model::RegisterRequest {
                session_id: id.into(), title: id.into(), runtime: "dsh".into(), owner_token: None,
            }).unwrap();
        }
        let input = serde_json::from_value(json!({
            "bot":"bot_pm","title":"Ship","status":"done",
            "session":{"runtime":"dsh","session_id":"child"}
        })).unwrap();
        assert!(super::super::ext::tasks::apply_change(&hub, super::super::ext::tasks::Change::Upsert { task: input }).is_ok());
        let tree = hub.store.document("session-tree").unwrap();
        assert_eq!(tree["value"]["links"]["child"]["parent"], "parent");
        assert_eq!(tree["value"]["links"]["child"]["kind"], "subtask");
        assert_eq!(hub.store.document(DOCUMENT).unwrap()["value"]["sessions"]["child"]["state"], "done", "the bound session is done at once");
        let result = settle(&hub).unwrap().unwrap();
        assert_eq!(result["counts"], json!({"done_release":1}), "{result}");
        assert_eq!(hub.store.document(DOCUMENT).unwrap()["value"]["sessions"]["child"]["state"], "done");
        assert!(archive_ids(&hub.store.document("workspaces").unwrap()["value"]).is_empty());
    }

    #[tokio::test]
    async fn reactivate_clears_archived_session_ids_and_preserves_wake_on_completion() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        let hub = super::super::Hub::open(super::super::Config {
            node_id: "wake-test".into(), database: dir.path().join("backend.sqlite"), peers: vec![],
        }, &ctx).unwrap();
        hub.store.register(super::super::model::RegisterRequest {
            session_id: "child".into(), title: "child".into(), runtime: "dsh".into(), owner_token: None,
        }).unwrap();
        let index = hub.store.document("session-index").unwrap();
        hub.store.save_document("session-index", index["revision"].as_u64().unwrap(),
            json!({"native_sessions":[{"dsh_session_id":"child","session_id":"child-alias"}]})).unwrap();
        let workspace_dir = dir.path().join("example");
        std::fs::create_dir(&workspace_dir).unwrap();
        let workspace_path = super::super::workspaces::canonical(workspace_dir.to_str().unwrap()).unwrap();
        let value = json!({
            "version": 2,
            "global": {
                "initialized": true,
                "workspaceIds": ["test"],
                "archivedSessionIds": ["child", "child-alias", "other"],
                "pinnedSessionIds": []
            },
            "tables": {"workspaces": {"test": {
                "path": workspace_path, "title": "Example", "sessionIds": [],
                "archivedSessionIds": ["child-alias", "other"]
            }}}
        });
        super::super::workspaces::validate(&value).expect("valid isolated workspace fixture");
        hub.store.save_document("workspaces", 0, value).unwrap();
        save_test_task(&hub, "old", "done", crate::now_ms().saturating_sub(1_000));

        assert!(reactivate(&hub, "child").unwrap());
        let workspace = hub.store.document("workspaces").unwrap();
        assert_eq!(workspace["value"]["global"]["archivedSessionIds"], json!(["other"]));
        assert_eq!(workspace["value"]["tables"]["workspaces"]["test"]["archivedSessionIds"], json!(["other"]));
        let now = crate::now_ms();
        let snapshot = snapshot(&hub, now).unwrap();
        assert_eq!(snapshot.states["child-alias"].state(), State::Active);
        let mut child = snapshot.sessions.into_iter().find(|row| row.id == "child").unwrap();
        assert_eq!(child.state, State::Active);
        let child_wake = child.reactivated_at;
        assert!(child_wake.is_some());
        assert_eq!(child.task_status.as_deref(), Some("done"));
        child.online = true;
        for offset in [0, MAINTENANCE_INTERVAL.as_millis() as u64, 300_000] {
            assert!(!has_work(&plan(&[child.clone()], &policy(), now + offset, Mode::Apply)));
        }
        let idle = plan(&[child], &policy(), now + policy().idle_timeout_ms(), Mode::Apply);
        assert!(idle.actions.iter().any(|item| item.category == "idle_release"));

        assert!(mark_done(&hub, &["child".into(), "child-alias".into()]).unwrap());
        assert!(maintain(&hub).unwrap().is_some());
        let states = state_document(&hub.store.document(DOCUMENT).unwrap()["value"]);
        assert_eq!(states["child"].state(), State::Done);
        assert_eq!(states["child"].reactivated_at, child_wake);
    }

    fn save_test_task(hub: &super::super::Hub, id: &str, status: &str, updated: u64) {
        let task = serde_json::from_value(json!({
            "id": id, "bot": "bot_test", "kind": "task", "title": id, "detail": "",
            "status": status, "reason": "", "payload": null, "session_uuid": "child",
            "nudged": 0, "last_activity": updated, "created": updated, "updated": updated,
            "closed": (status == "done").then_some(updated)
        })).unwrap();
        hub.ext.store.save_task(&task).unwrap();
    }

    #[test]
    fn busy_turn_protects_finished_task_and_idle_release() {
        let mut child = session("child");
        child.busy = true;
        child.task_status = Some("done".into());
        let now = child.updated_at + policy().idle_timeout_ms() + 1;
        assert!(!has_work(&plan(&[child.clone()], &policy(), now, Mode::Apply)));
        child.task_status = None;
        assert!(!has_work(&plan(&[child.clone()], &policy(), now, Mode::Apply)));
        child.busy = false;
        assert!(plan(&[child], &policy(), now, Mode::Apply).actions.iter().any(|item| item.category == "idle_release"));
        assert!(completion_report("  StAtUs: CoMpLeTe\nReport"));
    }

    #[tokio::test]
    async fn queued_child_assignment_protects_finished_task() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        let hub = super::super::Hub::open(super::super::Config {
            node_id: "pending-assignment-test".into(), database: dir.path().join("backend.sqlite"), peers: vec![],
        }, &ctx).unwrap();
        for id in ["parent", "child"] {
            hub.store.register(super::super::model::RegisterRequest {
                session_id: id.into(), title: id.into(), runtime: "dsh".into(), owner_token: None,
            }).unwrap();
        }
        hub.store.save_document("session-tree", 0,
            json!({"version":1,"links":{"child":{"parent":"parent","kind":"subtask"}}})).unwrap();
        let now = crate::now_ms();
        save_test_task(&hub, "closed", "done", now);
        hub.send("parent", super::super::model::SendRequest {
            relation: None,
            source: None,
            target: super::super::model::Address { node_id: hub.node_id().into(), session_id: "child".into() },
            content: "Continue".into(), title: None, idempotency_key: "child-assignment".into(),
            in_reply_to: None, interrupt: false, ttl_seconds: 60,
        }).unwrap();
        assert_eq!(hub.store.pending_count("child").unwrap(), 1);
        let mut child = snapshot(&hub, now).unwrap().sessions.into_iter().find(|row| row.id == "child").unwrap();
        assert!(child.busy);
        child.reactivated_at = None;
        assert!(!has_work(&plan(&[child], &policy(), now, Mode::Apply)));
        let workspace = super::super::workspaces::ensure(&hub).unwrap();
        let revision = workspace["revision"].as_u64().unwrap();
        let mut value = workspace["value"].clone();
        value["global"]["archivedSessionIds"] = json!(["child"]);
        let before = hub.store.document(DOCUMENT).unwrap();
        let mut next = state_document(&before["value"]);
        next.insert("child".into(), StateRow { visibility: Visibility::Archived, ..Default::default() });
        let error = hub.store.save_documents([
            (DOCUMENT, before["revision"].as_u64().unwrap(), states_to_value(&next)),
            ("workspaces", revision, value.clone()),
        ]).unwrap_err();
        assert!(error.to_string().contains("queued input"));
        assert_eq!(hub.store.document(DOCUMENT).unwrap(), before);
        assert_eq!(hub.store.document("workspaces").unwrap(), workspace);

        // Simulate an old Host writing only the workspace index before a restart.
        hub.store.save_document("workspaces", revision, value).unwrap();
        maintain(&hub).unwrap();
        assert_eq!(hub.store.document(DOCUMENT).unwrap()["value"]["sessions"]["child"]["state"], "active");
        let current = hub.store.document("workspaces").unwrap();
        assert_eq!(current["value"]["global"]["archivedSessionIds"], json!([]));
        assert_eq!(hub.ext.store.state("lifecycle_workspace_cursor").unwrap().unwrap()["revision"], current["revision"]);

    }

    #[tokio::test]
    async fn read_inventory_prefers_newest_or_open_task_over_older_done_task() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        let hub = super::super::Hub::open(super::super::Config {
            node_id: "task-order-test".into(), database: dir.path().join("backend.sqlite"), peers: vec![],
        }, &ctx).unwrap();
        hub.store.register(super::super::model::RegisterRequest {
            session_id: "child".into(), title: "child".into(), runtime: "dsh".into(), owner_token: None,
        }).unwrap();
        let now = crate::now_ms();
        save_test_task(&hub, "old", "done", now - 2);
        save_test_task(&hub, "new", "done", now);
        let child = || snapshot(&hub, now).unwrap().sessions.into_iter().find(|row| row.id == "child").unwrap();
        assert_eq!(child().task_closed_at, Some(now));
        save_test_task(&hub, "open", "doing", now - 1);
        assert_eq!(child().task_status.as_deref(), Some("doing"));
        assert_eq!(child().task_closed_at, None);
    }

    #[tokio::test]
    async fn archiving_a_parent_marks_its_children_done() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        let hub = super::super::Hub::open(super::super::Config {
            node_id: "parent-archive-test".into(), database: dir.path().join("backend.sqlite"), peers: vec![],
        }, &ctx).unwrap();
        let tree = hub.store.document("session-tree").unwrap();
        hub.store.save_document("session-tree", tree["revision"].as_u64().unwrap(), json!({
            "version":1,"links":{"child":{"parent":"parent","kind":"helper","title":"调研","created":1}}
        })).unwrap();
        let spaces = hub.store.document("workspaces").unwrap();
        let mut value = spaces["value"].clone();
        if value.is_null() { value = json!({"version":1,"global":{},"tables":{}}); }
        value["global"]["archivedSessionIds"] = json!(["parent"]);
        hub.store.save_document("workspaces", spaces["revision"].as_u64().unwrap(), value).unwrap();
        assert!(note_archived(&hub).unwrap());
        assert_eq!(hub.store.document(DOCUMENT).unwrap()["value"]["sessions"]["child"]["state"], "done");
        assert!(!note_archived(&hub).unwrap(), "idempotent");
    }

    #[tokio::test]
    async fn archiving_a_parent_marks_reactivated_child_before_archive_done_but_keeps_newer_wake() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "reactivated-child-test".into());
        let hub = super::super::Hub::open(super::super::Config {
            node_id: "reactivated-child-test".into(), database: dir.path().join("backend.sqlite"), peers: vec![],
        }, &ctx).unwrap();
        for id in ["parent", "before", "after"] {
            hub.store.register(super::super::model::RegisterRequest {
                session_id: id.into(), title: id.into(), runtime: "dsh".into(), owner_token: None,
            }).unwrap();
        }
        for child in ["before", "after"] {
            super::super::session_tree::register_child_session(
                &hub,
                super::super::session_tree::Link {
                    child,
                    child_id: None,
                    child_node_id: None,
                    parent: "parent",
                    parent_id: None,
                    kind: "helper",
                    title: child,
                    agent: None,
                    model: None,
                },
                None,
            ).unwrap();
        }
        let now = crate::now_ms();
        let document = hub.store.document(DOCUMENT).unwrap();
        hub.store.save_document(DOCUMENT, document["revision"].as_u64().unwrap(), states_to_value(&BTreeMap::from([
            ("parent".into(), StateRow { visibility: Visibility::Archived, state_changed_at: now - 1_000, ..Default::default() }),
            ("before".into(), StateRow { execution: ExecutionState::Active, reactivated_at: Some(now - 2_000), state_changed_at: now - 2_000, ..Default::default() }),
            ("after".into(), StateRow { execution: ExecutionState::Active, reactivated_at: Some(now), state_changed_at: now, ..Default::default() }),
        ]))).unwrap();
        let spaces = hub.store.document("workspaces").unwrap();
        let mut value = spaces["value"].clone();
        if value.is_null() { value = json!({"version": 1, "global": {}, "tables": {}}); }
        value["global"]["archivedSessionIds"] = json!(["parent"]);
        hub.store.save_document("workspaces", spaces["revision"].as_u64().unwrap(), value).unwrap();

        assert!(note_archived(&hub).unwrap());
        let states = state_document(&hub.store.document(DOCUMENT).unwrap()["value"]);
        assert_eq!(states["before"].state(), State::Done, "reactivation before the parent archive is covered by the cascade");
        assert_eq!(states["after"].state(), State::Active, "new work after the parent archive stays visible");
    }

    #[tokio::test]
    async fn snapshot_marks_bot_main_session_and_native_aliases_as_bot_main() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        let hub = super::super::Hub::open(
            super::super::Config {
                node_id: "bot-main-test".into(),
                database: dir.path().join("backend.sqlite"),
                peers: vec![],
            },
            &ctx,
        )
        .unwrap();
        let bots_doc = hub.store.document("bots").unwrap();
        hub.store.save_document(
            "bots",
            bots_doc["revision"].as_u64().unwrap(),
            json!({
                "bots": [{
                    "id": "bot_pm",
                    "name": "PM",
                    "backend_key": "tclaude",
                    "main_session": {"runtime": "dsh", "session_id": "session-bot-pm"}
                }]
            }),
        ).unwrap();
        let idx_doc = hub.store.document("session-index").unwrap();
        hub.store.save_document(
            "session-index",
            idx_doc["revision"].as_u64().unwrap(),
            json!({
                "native_sessions": [{
                    "session_id": "native-pm-thread",
                    "dsh_session_id": "session-bot-pm",
                    "backend_key": "tclaude"
                }]
            }),
        ).unwrap();
        hub.store.register(super::super::model::RegisterRequest {
            session_id: "session-bot-pm".into(),
            title: "PM".into(),
            runtime: "dsh".into(),
            owner_token: None,
        }).unwrap();
        hub.store.register(super::super::model::RegisterRequest {
            session_id: "session-ordinary".into(),
            title: "Ordinary".into(),
            runtime: "dsh".into(),
            owner_token: None,
        }).unwrap();

        let snap = snapshot(&hub, 100 * DAY_MS).unwrap();
        let main = snap.sessions.iter().find(|s| s.id == "session-bot-pm").unwrap();
        let ordinary = snap.sessions.iter().find(|s| s.id == "session-ordinary").unwrap();
        assert!(main.bot_main, "bot main session must be flagged as bot_main");
        assert!(!ordinary.bot_main, "ordinary session must not be flagged as bot_main");
    }

    #[tokio::test]
    async fn local_message_delivery_reactivates_done_and_archived_sessions_safely() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        let hub = super::super::Hub::open(
            super::super::Config {
                node_id: "reactivate-test".into(),
                database: dir.path().join("backend.sqlite"),
                peers: vec![],
            },
            &ctx,
        )
        .unwrap();
        for id in ["parent", "done-child", "archived-child", "purged-child", "quiet-archived", "remote-target"] {
            hub.store
                .register(super::super::model::RegisterRequest {
                    session_id: id.into(),
                    title: id.into(),
                    runtime: "dsh".into(),
                    owner_token: None,
                })
                .unwrap();
        }
        let doc = hub.store.document(DOCUMENT).unwrap();
        hub.store
            .save_document(
                DOCUMENT,
                doc["revision"].as_u64().unwrap(),
                states_to_value(&BTreeMap::from([
                    ("done-child".into(), StateRow { reactivated_at: None, execution: ExecutionState::Done, state_changed_at: 10, alias_of: None, ..Default::default() }),
                    ("archived-child".into(), StateRow { reactivated_at: None, visibility: Visibility::Archived, state_changed_at: 10, alias_of: Some("keeper".into()), ..Default::default() }),
                    ("purged-child".into(), StateRow { reactivated_at: None, visibility: Visibility::Purged, state_changed_at: 10, alias_of: None, ..Default::default() }),
                    ("quiet-archived".into(), StateRow { reactivated_at: None, visibility: Visibility::Archived, state_changed_at: 10, alias_of: None, ..Default::default() }),
                    ("remote-target".into(), StateRow { reactivated_at: None, visibility: Visibility::Archived, state_changed_at: 10, alias_of: None, ..Default::default() }),
                ])),
            )
            .unwrap();
        let rev_before_reads = hub.store.document(DOCUMENT).unwrap()["revision"].as_u64().unwrap();

        // Read-only operations and failed deliveries must never change lifecycle state.
        let _ = hub.directory().unwrap();
        assert!(hub.claim("done-child").unwrap().is_empty());
        assert!(hub.claim("archived-child").unwrap().is_empty());
        let addr = |id: &str| super::super::model::Address {
            node_id: hub.node_id().into(),
            session_id: id.into(),
        };
        assert!(hub.send("parent", super::super::model::SendRequest {
            relation: None,
            source: None,
            target: addr("archived-child"),
            content: "   ".into(),
            title: None,
            idempotency_key: "bad-empty".into(),
            in_reply_to: None,
            interrupt: true,
            ttl_seconds: 60,
        }).is_err());
        hub.archiving.lock().insert(addr("archived-child"));
        assert!(hub.send("parent", super::super::model::SendRequest {
            relation: None,
            source: None,
            target: addr("archived-child"),
            content: "blocked while archiving".into(),
            title: None,
            idempotency_key: "blocked-archiving".into(),
            in_reply_to: None,
            interrupt: true,
            ttl_seconds: 60,
        }).is_err());
        hub.archiving.lock().remove(&addr("archived-child"));
        let expired_inbound = super::super::model::Message {
            relation: None,
            id: uuid::Uuid::new_v4().to_string(),
            source: super::super::model::Address { node_id: "peer-node".into(), session_id: "peer-session".into() },
            target: addr("remote-target"),
            content: "already expired".into(),
            images: vec![],
            title: None,
            idempotency_key: "expired-peer".into(),
            in_reply_to: None,
            interrupt: true,
            hop_count: 0,
            delegation_chain: Vec::new(),
            created_at: 1,
            expires_at: 2,
            status: super::super::model::Status::Queued,
            detail: None,
        };
        let expired_saved = hub.receive("peer-node", expired_inbound).unwrap();
        assert_eq!(expired_saved.status, super::super::model::Status::Expired);
        assert_eq!(hub.store.document(DOCUMENT).unwrap()["revision"].as_u64().unwrap(), rev_before_reads);

        // Successful local sends move Done/Archived back to Active while Purged/quiet remain untouched.
        let first_req = super::super::model::SendRequest {
            relation: None,
            source: None,
            target: addr("archived-child"),
            content: "resume archived child".into(),
            title: None,
            idempotency_key: "wake-archived".into(),
            in_reply_to: None,
            interrupt: true,
            ttl_seconds: 60,
        };
        let sent_archived = hub.send("parent", first_req.clone()).unwrap();
        hub.send("parent", super::super::model::SendRequest {
            relation: None,
            source: None,
            target: addr("done-child"),
            content: "resume done child".into(),
            title: None,
            idempotency_key: "wake-done".into(),
            in_reply_to: None,
            interrupt: true,
            ttl_seconds: 60,
        }).unwrap();
        hub.send("parent", super::super::model::SendRequest {
            relation: None,
            source: None,
            target: addr("purged-child"),
            content: "cannot revive purged".into(),
            title: None,
            idempotency_key: "wake-purged".into(),
            in_reply_to: None,
            interrupt: true,
            ttl_seconds: 60,
        }).unwrap();

        let now = crate::now_ms();
        let live_inbound = super::super::model::Message {
            relation: None,
            id: uuid::Uuid::new_v4().to_string(),
            source: super::super::model::Address { node_id: "peer-node".into(), session_id: "peer-session".into() },
            target: addr("remote-target"),
            content: "wake from peer".into(),
            images: vec![],
            title: None,
            idempotency_key: "wake-peer".into(),
            in_reply_to: None,
            interrupt: true,
            hop_count: 0,
            delegation_chain: Vec::new(),
            created_at: now,
            expires_at: now + 60_000,
            status: super::super::model::Status::Queued,
            detail: None,
        };
        let saved_inbound = hub.receive("peer-node", live_inbound).unwrap();
        assert_eq!(saved_inbound.status, super::super::model::Status::Received);

        let states = state_document(&hub.store.document(DOCUMENT).unwrap()["value"]);
        assert_eq!(states["done-child"].state(), State::Active);
        assert_eq!(states["archived-child"].state(), State::Active);
        assert_eq!(states["archived-child"].alias_of, None);
        assert_eq!(states["remote-target"].state(), State::Active);
        assert_eq!(states["purged-child"].state(), State::Purged);
        assert_eq!(states["quiet-archived"].state(), State::Archived);

        // Idempotent replay of an already-accepted message after re-archiving must not reactivate it.
        assert_eq!(hub.claim("archived-child").unwrap().len(), 1);
        hub.settle("archived-child", &sent_archived.id, super::super::model::Status::Accepted, None).unwrap();
        let doc = hub.store.document(DOCUMENT).unwrap();
        let mut rearchived = state_document(&doc["value"]);
        rearchived.insert("archived-child".into(), StateRow { reactivated_at: None, visibility: Visibility::Archived, state_changed_at: now + 1, alias_of: None, ..Default::default() });
        hub.store.save_document(DOCUMENT, doc["revision"].as_u64().unwrap(), states_to_value(&rearchived)).unwrap();
        let replay = hub.send("parent", first_req).unwrap();
        assert_eq!(replay.id, sent_archived.id);
        let states_after_replay = state_document(&hub.store.document(DOCUMENT).unwrap()["value"]);
        assert_eq!(states_after_replay["archived-child"].state(), State::Archived);
    }
}
