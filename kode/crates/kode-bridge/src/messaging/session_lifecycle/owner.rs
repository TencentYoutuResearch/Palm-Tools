use super::*;

// ---- owner-side snapshot and application ---------------------------------

/// Cheap admission check used on session creation. Reads only the tree links,
/// the lifecycle state document and the messaging registry — no git scans.
pub fn admission_for_parent(hub: &super::super::Hub, parent: &str) -> (Policy, Admission) {
    admission_with_starting(hub, parent, 0)
}

pub(in crate::messaging) fn admission_with_starting(hub: &super::super::Hub, parent: &str, starting: usize) -> (Policy, Admission) {
    let policy = super::super::integrations::settings(hub)
        .map(|settings| Policy::from_settings(&settings))
        .unwrap_or_default();
    if !policy.enabled {
        return (policy, Admission::Start);
    }
    let links = hub.store.document("session-tree").map(|d| d["value"].clone()).unwrap_or_default();
    let states = state_document(&hub.store.document(DOCUMENT).map(|d| d["value"].clone()).unwrap_or_default());
    let online: HashSet<String> = hub.store.sessions().unwrap_or_default().into_iter()
        .filter(|info| info.online).map(|info| info.address.session_id).collect();
    let active: Vec<Session> = links["links"].as_object().into_iter().flatten()
        .filter(|(_, link)| link["parent"].as_str() == Some(parent))
        .filter(|(id, _)| online.contains(*id))
        .filter(|(id, _)| !states.get(*id).is_some_and(|r| matches!(r.state(), State::Archived | State::Purged | State::Done)))
        .map(|(id, link)| Session {
            id: id.clone(),
            parent_id: Some(parent.into()),
            child_kind: link["kind"].as_str().map(str::to_owned),
            online: true,
            state: states.get(id).map(|r| r.state()).unwrap_or_default(),
            ..Default::default()
        })
        .collect();
    let mut remaining = policy.clone();
    remaining.max_children = remaining.max_children.saturating_sub(starting);
    let decision = admit(&active, parent, &remaining);
    (policy, decision)
}

/// Everything the decision core needs, read from the same durable sources on
/// every node (messaging registry, runtime projections, tree links, tasks and
/// worktrees). Read-only: used by both the dry-run and the apply endpoints.
pub struct Snapshot {
    pub sessions: Vec<Session>,
    pub states: BTreeMap<String, StateRow>,
    pub policy: Policy,
    pub revision: u64,
    workspaces: Value,
}
pub fn snapshot(hub: &super::super::Hub, now: u64) -> Result<Snapshot> {
    read_snapshot(hub, now, true)
}

pub(in crate::messaging) fn inventory_tree(hub: &super::super::Hub, now: u64) -> Result<TreeView> {
    let snapshot = read_snapshot(hub, now, false)?;
    Ok(tree(&snapshot.sessions, &snapshot.policy, now))
}

pub(super) fn read_snapshot(hub: &super::super::Hub, now: u64, include_plan_inputs: bool) -> Result<Snapshot> {
    read_inventory(hub, now, if include_plan_inputs { Inventory::Fresh } else { Inventory::Tree })
}

pub(in crate::messaging) fn preview(hub: &std::sync::Arc<super::super::Hub>, now: u64) -> Result<Snapshot> {
    read_inventory(hub, now, Inventory::Preview(hub))
}

enum Inventory<'a> {
    Tree,
    Preview(&'a std::sync::Arc<super::super::Hub>),
    Background,
    Fresh,
}

fn read_inventory(hub: &super::super::Hub, now: u64, inventory: Inventory<'_>) -> Result<Snapshot> {
    let include_plan_inputs = !matches!(inventory, Inventory::Tree);
    let policy = Policy::for_runtime(&super::super::integrations::settings(hub)?);
    let doc = hub.store.document(DOCUMENT)?;
    let revision = doc["revision"].as_u64().unwrap_or(0);
    let states = state_document(&doc["value"]);
    let links = hub.store.document("session-tree")?["value"].clone();
    let workspaces = super::super::workspaces::ensure(hub)?;
    let archived_ids: Vec<String> = workspaces["value"]["global"]["archivedSessionIds"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|v| v.as_str().map(str::to_owned))
        .collect();
    let archived_set: HashSet<&str> = archived_ids.iter().map(String::as_str).collect();
    let link_rows = links["links"].as_object().cloned().unwrap_or_default();
    let mut tasks = HashMap::new();
    if include_plan_inputs {
        for task in super::super::ext::tasks::view(hub, None).unwrap_or_default() {
            if let Some(id) = task.session_uuid {
                let closed = matches!(task.status.as_str(), "done" | "cancelled")
                    .then(|| task.closed.unwrap_or(task.updated));
                let entry = tasks.entry(id).or_insert_with(|| (task.status.clone(), closed));
                if entry.1.is_some() && closed.is_none() {
                    *entry = (task.status, closed);
                }
            }
        }
    }
    let ctx = hub.ctx.upgrade();
    // Include cold rows for archive aliases but only probe live owners.
    let historical = ctx.as_ref().map(|ctx| ctx.runtimes.shared_identities()).unwrap_or_default();
    let active = ctx.as_ref().map(|ctx| ctx.runtimes.directory(None, true)).unwrap_or_default();
    let projections: HashMap<String, &Value> = historical.iter()
        .filter(|row| row["dto"]["status"] == "exited").chain(active.iter())
        .filter_map(|row| Some((format!("kode:runtime:gui:{}",row["local_id"].as_u64()?),row)))
        .collect();
    // A messaging registration may use a DSH id while the archive records
    // the UUID or GUI principal of the same runtime projection (or vice versa).
    let archived_aliases: HashSet<_> = projections
        .iter()
        .filter(|(id, row)| {
            archived_set.contains(id.as_str())
                || runtime_aliases(&row["dto"]).any(|alias| archived_set.contains(alias))
        })
        .flat_map(|(id, row)| std::iter::once(id.as_str()).chain(runtime_aliases(&row["dto"])))
        .collect();
    let mut worktrees: HashMap<String, Worktree> = HashMap::new();
    if include_plan_inputs {
        // A scan failure must not hide the inventory. Decisions that can
        // release or archive a session need current worktree state.
        let scan = match inventory {
            Inventory::Preview(hub) => super::super::worktrees::scan_http(hub, &Default::default(), false),
            Inventory::Background => super::super::worktrees::scan(hub, &Default::default()),
            Inventory::Fresh => super::super::worktrees::scan_fresh(hub, &Default::default()),
            Inventory::Tree => unreachable!(),
        };
        if let Ok(scanned) = scan {
            for repo in scanned["repositories"].as_array().into_iter().flatten() {
                for row in repo["worktrees"].as_array().into_iter().flatten() {
                    if let Some(owner) = row["owner_session_id"].as_str().filter(|_| row["is_kode_managed"] == true) {
                        worktrees.insert(owner.into(), worktree_from_scan_row(row));
                    }
                }
            }
        }
    }
    let mut bot_main_ids: HashSet<String> = HashSet::new();
    if let Some((_, roster)) = include_plan_inputs.then(|| super::super::bots::roster(hub).ok()).flatten() {
        let mut raw_mains: HashSet<String> = HashSet::new();
        for bot in roster.bots {
            if let Some(main) = bot.main_session {
                raw_mains.insert(main.session_id.clone());
                bot_main_ids.insert(main.session_id.clone());
                if let Some(local_id) = ctx
                    .as_ref()
                    .and_then(|ctx| ctx.runtimes.find(&main.runtime, &main.session_id))
                {
                    bot_main_ids.insert(format!("kode:runtime:gui:{local_id}"));
                }
            }
        }
        if !raw_mains.is_empty() {
            if let Ok(index) = hub.store.document("session-index") {
                if let Some(rows) = index["value"]["native_sessions"].as_array() {
                    for row in rows {
                        let dsh_id = row["dsh_session_id"].as_str().unwrap_or_default();
                        let native_sid = row["session_id"].as_str().unwrap_or_default();
                        if !dsh_id.is_empty() && raw_mains.contains(dsh_id) && !native_sid.is_empty() {
                            bot_main_ids.insert(native_sid.to_owned());
                        }
                    }
                }
            }
        }
    }
    let is_bot_main = |id: &str, native_id: &str, dto: &Value| -> bool {
        bot_main_ids.contains(id)
            || (!native_id.is_empty() && bot_main_ids.contains(native_id))
            || dto["runtime_session_id"]
                .as_str()
                .is_some_and(|r| bot_main_ids.contains(r))
            || dto["session_uuid"]
                .as_str()
                .is_some_and(|u| bot_main_ids.contains(u))
    };
    let pending_for = |id: &str, projection: Option<&Value>| {
        if !include_plan_inputs {
            return None;
        }
        let ctx = ctx.as_ref()?;
        let local_id = id.strip_prefix("kode:runtime:gui:").and_then(|id| id.parse().ok())
            .or_else(|| projection?.get("local_id")?.as_u64())?;
        crate::pending_interaction(ctx, local_id)
    };
    let busy_for = |id: &str, dto: &Value, projection: Option<&Value>| {
        runtime_busy(dto)
            || (include_plan_inputs && (
                hub.store.pending_count(id).is_ok_and(|count| count > 0)
                || projection.and_then(|row| row["local_id"].as_u64().or_else(|| row["dto"]["id"].as_u64()))
                    .or_else(|| id.strip_prefix("kode:runtime:gui:").and_then(|id| id.parse().ok()))
                    .is_some_and(|local_id| hub.ext.store.last_session_lifecycle(local_id)
                        .is_ok_and(|event| event.is_some_and(|(kind, _)| kind == "session.turn_started")))
            ))
    };
    let worktree_for = |id: &str, native_id: &str, dto: &Value| {
        std::iter::once(id).chain(std::iter::once(native_id)).chain(runtime_aliases(dto))
            .filter_map(|key| worktrees.get(key))
            .max_by_key(|worktree| worktree.state == WorktreeState::Dirty)
            .cloned()
    };
    let live_projections_by_alias: HashMap<_, _> = active.iter()
        .flat_map(|row| runtime_aliases(&row["dto"]).map(move |alias| (alias, row)))
        .collect();
    let mut sessions: Vec<Session> = hub
        .store
        .sessions()?
        .into_iter()
        .map(|info| {
            let id = info.address.session_id;
            let projection = projections.get(&id).copied();
            let dto = projection.map(|row| &row["dto"]).unwrap_or(&Value::Null);
            let native_id = dto["session_uuid"]
                .as_str()
                .or_else(|| dto["runtime_session_id"].as_str())
                .unwrap_or_else(|| {
                    id.strip_prefix("native:").unwrap_or("")
                })
                .to_owned();
            let link = link_rows.get(&id);
            let stored = states.get(&id);
            let is_archived = archived_set.contains(id.as_str()) || archived_aliases.contains(id.as_str());
            let fallback = if info.online { State::Active } else { State::Done };
            let (state, state_changed_at) = effective_state(stored, is_archived, fallback);
            let protection_projection = projection.or_else(|| live_projections_by_alias.get(id.as_str()).copied());
            let pending = pending_for(&id, protection_projection);
            let protection_dto = protection_projection.map(|row| &row["dto"]).unwrap_or(dto);
            let task = [tasks.get(&native_id), tasks.get(&id)]
                .into_iter().flatten().min_by_key(|(_, closed)| closed.is_some());
            let bot_main = is_bot_main(&id, &native_id, dto);
            let updated_at = info.updated_at.max(dto["updated_at"].as_u64().unwrap_or(0));
            Session {
                id: id.clone(),
                title: info.title,
                runtime: info.runtime,
                backend: dto["backend_key"].as_str().unwrap_or_default().into(),
                cwd: dto["cwd"].as_str().unwrap_or_default().into(),
                native_id: native_id.clone(),
                online: info.online && !matches!(state, State::Archived | State::Purged),
                busy: busy_for(&id, protection_dto, protection_projection),
                updated_at,
                state,
                state_changed_at: state_changed_at.unwrap_or(if state == State::Done { updated_at } else { now }),
                reactivated_at: stored.and_then(|row| row.reactivated_at),
                parent_id: link.and_then(|l| l["parent"].as_str()).map(str::to_owned),
                child_kind: link.and_then(|l| l["kind"].as_str()).map(str::to_owned),
                task_status: task.map(|(status, _)| status.clone()),
                task_closed_at: task.and_then(|(_, closed)| *closed),
                pending_question: pending.as_ref().is_some_and(|e| e.r#type == "ask_user_question"),
                pending_plan: pending.as_ref().is_some_and(|e| e.r#type == "plan_proposed"),
                bot_main,
                worktree: worktree_for(&id, &native_id, protection_dto),
                alias_of: stored.and_then(|r| r.alias_of.clone()),
            }
        })
        .collect();
    // Keep one inventory entry when a runtime projection also registered for messaging.
    let registered: HashSet<_> = sessions.iter().map(|session| session.id.as_str()).collect();
    let runtime_only = projections.iter().filter_map(|(id, row)| {
        (!registered.contains(id.as_str())
            && !runtime_aliases(&row["dto"]).any(|alias| registered.contains(alias)))
            .then_some(*row)
    });
    let mut runtime_only = sessions_from_directory(runtime_only, &states, &links, &archived_ids, now);
    for row in &mut runtime_only {
        let projection = projections[&row.id];
        let dto = &projection["dto"];
        let pending = pending_for(&row.id, Some(projection));
        row.busy = busy_for(&row.id, dto, Some(projection));
        row.pending_question = pending.as_ref().is_some_and(|e| e.r#type == "ask_user_question");
        row.pending_plan = pending.as_ref().is_some_and(|e| e.r#type == "plan_proposed");
        if let Some((status, closed)) = [tasks.get(&row.native_id), tasks.get(&row.id)]
            .into_iter().flatten().min_by_key(|(_, closed)| closed.is_some())
        {
            row.task_status = Some(status.clone());
            row.task_closed_at = *closed;
        }
        row.bot_main = is_bot_main(&row.id, &row.native_id, dto);
        row.worktree = worktree_for(&row.id, &row.native_id, dto);
    }
    sessions.extend(runtime_only);
    Ok(Snapshot { sessions, states, policy, revision, workspaces })
}

pub(in crate::messaging) fn archive_ids(value: &Value) -> HashSet<&str> {
    value["global"]["archivedSessionIds"].as_array().into_iter().flatten()
        .filter_map(Value::as_str).collect()
}

fn workspace_archive_ids(value: &Value) -> HashSet<&str> {
    let mut archived = archive_ids(value);
    archived.extend(value.pointer("/tables/workspaces").and_then(Value::as_object)
        .into_iter().flatten().flat_map(|(_, row)| {
            row["archivedSessionIds"].as_array().into_iter().flatten().filter_map(Value::as_str)
        }));
    archived
}

fn remove_archive_ids(value: &mut Value, ids: &HashSet<String>) {
    let remove = |row: &mut Value| {
        if let Some(list) = row.get_mut("archivedSessionIds").and_then(Value::as_array_mut) {
            list.retain(|entry| !entry.as_str().is_some_and(|id| ids.contains(id)));
        }
    };
    remove(&mut value["global"]);
    if let Some(workspaces) = value.pointer_mut("/tables/workspaces").and_then(Value::as_object_mut) {
        for row in workspaces.values_mut() {
            remove(row);
        }
    }
}

/// Archive membership for session readers.
pub(in crate::messaging) fn archive_projection(workspaces: &Value, lifecycle: &Value) -> HashSet<String> {
    let mut archived: HashSet<_> = workspace_archive_ids(workspaces).into_iter().map(str::to_owned).collect();
    archived.extend(state_document(lifecycle).into_iter().filter_map(|(id, row)| {
        (row.visibility != Visibility::Visible).then_some(id)
    }));
    archived
}

/// Apply explicit archive transitions to the same identity set used by wake.
pub(in crate::messaging) fn save_workspace_archive(
    hub: &super::super::Hub,
    expected: u64,
    mut value: Value,
) -> Result<Value> {
    let old = hub.store.document("workspaces")?;
    anyhow::ensure!(old["revision"].as_u64() == Some(expected), "configuration changed; reload before saving");
    let before = workspace_archive_ids(&old["value"]);
    let after = workspace_archive_ids(&value);
    let previous_global = archive_ids(&old["value"]);
    let next_global = archive_ids(&value);
    let added = after.difference(&before).chain(next_global.difference(&previous_global))
        .map(|id| (*id).to_owned()).collect::<Vec<_>>();
    let removed = before.difference(&after).chain(previous_global.difference(&next_global))
        .map(|id| (*id).to_owned()).collect::<Vec<_>>();
    if added.is_empty() && removed.is_empty() {
        return hub.store.save_document("workspaces", expected, value);
    }

    let _guard = ARCHIVE_WRITE.lock().unwrap_or_else(|error| error.into_inner());
    anyhow::ensure!(
        hub.store.document("workspaces")?["revision"].as_u64() == Some(expected),
        "configuration changed; reload before saving"
    );
    let restored: HashSet<_> = expand_ids(hub, &removed).into_iter().collect();
    let archived: HashSet<_> = expand_ids(hub, &added).into_iter()
        .filter(|id| !restored.contains(id)).collect();
    remove_archive_ids(&mut value, &restored);
    let now = crate::now_ms();
    let inventory = read_inventory(hub, now, Inventory::Background)?;
    let mut states = inventory.states;
    anyhow::ensure!(
        !inventory.sessions.iter().any(|session| session.busy &&
            (archived.contains(&session.id) || archived.contains(&session.native_id))),
        "The target session has active work or queued input"
    );
    for (ids, visibility) in [(&archived, Visibility::Archived), (&restored, Visibility::Visible)] {
        for id in ids {
            if visibility == Visibility::Archived {
                anyhow::ensure!(hub.store.pending_count(id)? == 0, "The target session has active work or queued input");
            }
            let row = states.entry(id.clone()).or_default();
            if row.visibility == Visibility::Purged || (visibility == Visibility::Archived && row.visibility == visibility) {
                continue;
            }
            row.visibility = visibility;
            row.state_changed_at = now;
            row.alias_of = None;
            if visibility == Visibility::Visible {
                row.execution = ExecutionState::Active;
                row.reactivated_at = Some(now);
            }
        }
    }
    let mut saved = hub.store.save_documents([
        ("workspaces", expected, value),
        (DOCUMENT, inventory.revision, states_to_value(&states)),
    ])?;
    Ok(saved.remove(0))
}

/// Execute a plan: the state document and existing archive list are written
/// only when `apply` is set; purge needs the explicit `Mode::Purge`. Process
/// release / worktree cleanup are returned as effects for an explicit opt-in,
/// never performed by the default archive-only run.
// Serialize the paired lifecycle and workspace writes for maintenance and wake.
static ARCHIVE_WRITE: std::sync::Mutex<()> = std::sync::Mutex::new(());

pub fn execute(hub: &super::super::Hub, mode: Mode, release: bool, cleanup_worktrees: bool) -> Result<Value> {
    execute_with_snapshot(hub, mode, release, cleanup_worktrees, snapshot)
}

fn execute_with_snapshot(
    hub: &super::super::Hub, mode: Mode, release: bool, cleanup_worktrees: bool,
    read: impl FnOnce(&super::super::Hub, u64) -> Result<Snapshot>,
) -> Result<Value> {
    let now = crate::now_ms();
    let snapshot = read(hub, now)?;
    let planned = plan(&snapshot.sessions, &snapshot.policy, now, mode);
    let mut written = false;
    if mode.writes() {
        let next = apply(&snapshot.states, &planned, now, mode)?;
        let mut edits = Vec::new();
        if next != snapshot.states {
            edits.push((DOCUMENT, snapshot.revision, states_to_value(&next)));
        }
        let archived: Vec<String> = planned
            .actions
            .iter()
            .filter(|a| a.kind == ActionKind::Archive)
            .map(|a| a.session_id.clone())
            .collect();
        if !archived.is_empty() {
            let doc = &snapshot.workspaces;
            let mut value = doc["value"].clone();
            let list = value["global"]["archivedSessionIds"].as_array_mut();
            let mut ids: Vec<Value> = if let Some(list) = list {
                list.clone()
            } else {
                value["global"]["archivedSessionIds"] = json!([]);
                value["global"]["archivedSessionIds"].as_array().cloned().unwrap_or_default()
            };
            for id in archived {
                if !ids.iter().any(|v| v.as_str() == Some(id.as_str())) {
                    ids.push(json!(id));
                }
            }
            value["global"]["archivedSessionIds"] = json!(ids);
            super::super::workspaces::validate(&value)?;
            edits.push(("workspaces", doc["revision"].as_u64().unwrap_or(0), value));
        }
        if !edits.is_empty() {
            let _guard = ARCHIVE_WRITE.lock().unwrap_or_else(|error| error.into_inner());
            // Lifecycle-only edits also depend on the archive membership read
            // by the plan. The transaction checks revisions for every edit.
            hub.store.save_documents_with_workspace_revision(
                edits, Some(snapshot.workspaces["revision"].as_u64().unwrap_or(0)),
            )?;
            written = true;
        }
    }
    let mut effects: Vec<Value> = planned
        .actions
        .iter()
        .filter(|a| {
            (a.kind == ActionKind::ReleaseProcess && release)
                || (a.kind == ActionKind::CleanupWorktree && cleanup_worktrees)
        })
        .map(|a| json!({"kind":a.kind,"session_id":a.session_id,"target":a.alias_of}))
        .collect();
    // Only merged, clean worktrees reach this branch; cleanup goes through the
    // existing Kode worktree cleanup API rather than deleting directories here.
    if cleanup_worktrees && mode.writes() {
        let protected = super::super::ext::session_tools::protected_startup_worktrees(hub)?;
        for item in planned.actions.iter().filter(|a| a.kind == ActionKind::CleanupWorktree) {
            let Some(path) = item.alias_of.as_deref() else { continue };
            if protected.contains(path) {
                continue;
            }
            let outcome = match super::super::worktrees::cleanup(hub, super::super::worktrees::CleanupInput {
                worktree_path: Some(path.into()), discard_ignored: true, ..Default::default()
            }) {
                Ok(value) => json!({"kind":"cleanup_worktree","session_id":item.session_id,"target":path,"result":value}),
                Err(error) => json!({"kind":"cleanup_worktree","session_id":item.session_id,"target":path,"error":error.to_string()}),
            };
            effects.push(outcome);
        }
    }
    Ok(json!({
        "mode": planned.mode,
        "written": written,
        "counts": planned.counts,
        "actions": planned.actions,
        "tree": planned.tree,
        "effects": effects,
        "release_requested": release,
        "cleanup_worktrees_requested": cleanup_worktrees,
    }))
}

// ---- completion signals --------------------------------------------------
//
// `Done` is written here, but nothing else is invented: the same `plan`,
// `execute` and `release_processes` chain archives, cascades and stops the
// agent. These helpers only turn an external completion signal into a state
// row keyed the way `snapshot` reads it.

/// Expand ids with the durable aliases the lifecycle snapshot uses: dsh ↔
/// native ids from the session index, and runtime projection ids from the
/// runtime directory. One pass over each source, then closure over the pairs.
pub(in crate::messaging) fn expand_ids(hub: &super::super::Hub, ids: &[String]) -> Vec<String> {
    let snapshots = hub.ctx.upgrade().map(|ctx| ctx.runtimes.shared_identities()).unwrap_or_default();
    let graph = super::super::bot_prompt::session_alias_graph(hub, &snapshots);
    let mut pending = ids.to_vec();
    let mut seen = HashSet::new();
    while let Some(id) = pending.pop() {
        if !id.is_empty() && seen.insert(id.clone()) {
            pending.extend(graph.get(&id).into_iter().flatten().cloned());
        }
    }
    let mut ids: Vec<_> = seen.into_iter().collect();
    ids.sort();
    ids
}

/// Wake a finished local session and clear its workspace archive aliases.
pub fn reactivate(hub: &super::super::Hub, session_id: &str) -> Result<bool> {
    restore_session(hub, session_id, false)
}

pub(in crate::messaging) fn restore_session(hub: &super::super::Hub, session_id: &str, explicit: bool) -> Result<bool> {
    if session_id.trim().is_empty() {
        return Ok(false);
    }
    let _archive_write = ARCHIVE_WRITE.lock().unwrap_or_else(|error| error.into_inner());
    let ids = expand_ids(hub, &[session_id.to_owned()]);
    let now = crate::now_ms();
    for _ in 0..4 {
        let document = hub.store.document(DOCUMENT)?;
        let revision = document["revision"].as_u64().unwrap_or(0);
        let mut states = state_document(&document["value"]);
        if ids.iter().any(|id| states.get(id).is_some_and(|row| row.visibility == Visibility::Purged)) {
            anyhow::ensure!(!explicit, "The session was purged");
            return Ok(false);
        }
        let workspace = super::super::workspaces::ensure(hub)?;
        let mut value = workspace["value"].clone();
        remove_archive_ids(&mut value, &ids.iter().cloned().collect());
        let unarchive = value != workspace["value"];
        let wake = unarchive || ids.iter().any(|id| {
            states.get(id).is_some_and(|row| matches!(row.state(), State::Idle | State::Done | State::Archived))
        });
        if !wake {
            return Ok(false);
        }
        for id in &ids {
            states.insert(id.clone(), StateRow {
                execution: ExecutionState::Active, state_changed_at: now, alias_of: None, reactivated_at: Some(now), ..Default::default() });
        }
        let mut edits = vec![(DOCUMENT, revision, states_to_value(&states))];
        if unarchive {
            super::super::workspaces::validate(&value)?;
            edits.push(("workspaces", workspace["revision"].as_u64().unwrap_or(0), value));
        }
        match hub.store.save_documents(edits) {
            Ok(_) => return Ok(true),
            Err(error) if error.to_string().contains("configuration changed") => {
                tracing::debug!(%error, "session lifecycle reactivate retry");
            }
            Err(error) => return Err(error),
        }
    }
    anyhow::bail!("session lifecycle wake could not commit after retries")
}

/// Write `Done` for these ids through the same revision-CAS document as
/// `execute`. Archived/purged records are never resurrected.
pub fn mark_done(hub: &super::super::Hub, ids: &[String]) -> Result<bool> {
    mark_done_inner(hub, ids)
}

fn mark_done_inner(hub: &super::super::Hub, ids: &[String]) -> Result<bool> {
    let now = crate::now_ms();
    for _ in 0..4 {
        let document = hub.store.document(DOCUMENT)?;
        let revision = document["revision"].as_u64().unwrap_or(0);
        let mut states = state_document(&document["value"]);
        let before = states.clone();
        for id in ids.iter().filter(|id| !id.is_empty()) {
            let prior = states.get(id.as_str());
            if prior.is_some_and(|row| {
                row.visibility != Visibility::Visible
                    || row.execution == ExecutionState::Done
            }) {
                continue;
            }
            let row = states.entry(id.clone()).or_default();
            row.execution = ExecutionState::Done;
            row.state_changed_at = now;
        }
        if states == before {
            return Ok(false);
        }
        match hub.store.save_document(DOCUMENT, revision, states_to_value(&states)) {
            Ok(_) => return Ok(true),
            Err(error) => tracing::debug!(%error, "session lifecycle mark_done retry"),
        }
    }
    anyhow::bail!("session lifecycle completion could not commit after retries")
}

pub(super) fn completion_report(content: &str) -> bool {
    let first = content.lines().next().unwrap_or_default().trim_start();
    first.starts_with("状态：完成") || first.starts_with("状态:完成")
        || first.get(.."status: complete".len()).is_some_and(|prefix| prefix.eq_ignore_ascii_case("status: complete"))
}

/// A child session that reports "状态：完成" back to the conversation that
/// created it is done even while its process stays up. The tree link is the
/// only authority for the relation; no existence check (a link may be written
/// before the child registers).
pub fn mark_done_on_completion(
    hub: &super::super::Hub,
    source: &str,
    content: &str,
    reply_to: Option<&str>,
) -> Result<bool> {
    let Some(reply) = reply_to.filter(|r| !r.is_empty()) else { return Ok(false) };
    if !completion_report(content) {
        return Ok(false);
    }
    let parent = hub.store.get(reply)?.map(|m| m.source.session_id).unwrap_or_default();
    if parent.is_empty() {
        return Ok(false);
    }
    let tree = hub.store.document(super::super::session_tree::DOCUMENT)?;
    let links = &tree["value"]["links"];
    let ids = expand_ids(hub, &[source.to_owned(), format!("kode:runtime:gui:{source}")]);
    let parents = expand_ids(hub, &[parent]);
    if !ids.iter().filter_map(|id| super::super::session_tree::local_parent(links, id))
        .any(|link_parent| parents.iter().any(|parent| parent == link_parent))
    {
        return Ok(false);
    }
    mark_done(hub, &ids)
}

/// A closed board task finishes the conversation bound to it.
pub fn note_task_finished(hub: &super::super::Hub, session_uuid: Option<&str>, session_id: Option<u64>) -> Result<bool> {
    let Some(id) = session_uuid.filter(|s| !s.is_empty()) else { return Ok(false) };
    let mut ids = vec![id.to_owned()];
    if let Some(local) = session_id {
        ids.push(format!("kode:runtime:gui:{local}"));
    }
    mark_done(hub, &expand_ids(hub, &ids))
}

/// Terminal lifecycle states never belong in startup auto-resume. Return the
/// strongest reason so the Host can drop stale restart intent and discovery
/// entries before it tries to inspect a transcript.
pub fn terminal_recovery_reason(hub: &super::super::Hub, seeds: &[String]) -> Result<Option<&'static str>> {
    let ids = expand_ids(hub, seeds);
    if ids.is_empty() {
        return Ok(None);
    }
    let document = hub.store.document(DOCUMENT)?;
    let states = state_document(&document["value"]);
    if ids.iter().any(|id| states.get(id).is_some_and(|row| row.state() == State::Purged)) {
        return Ok(Some("lifecycle_purged"));
    }
    if ids.iter().any(|id| states.get(id).is_some_and(|row| row.state() == State::Archived)) {
        return Ok(Some("lifecycle_archived"));
    }
    if ids.iter().any(|id| states.get(id).is_some_and(|row| row.state() == State::Done)) {
        return Ok(Some("lifecycle_done"));
    }
    Ok(None)
}

/// A closed board task no longer owns startup recovery. Tell its live DSH
/// Host to drop the durable intent now; the next boot still filters terminal
/// tasks/lifecycle state if the Host was offline when this was sent.
pub fn forget_restart_intent(
    hub: &super::super::Hub,
    session_uuid: Option<&str>,
    session_id: Option<u64>,
    request_id: &str,
) {
    let Some(ctx) = hub.ctx.upgrade() else { return };
    let local = session_id
        .filter(|id| ctx.runtimes.snapshot(*id).is_some_and(|dto| dto["runtime"] == "dsh"))
        .or_else(|| {
            session_uuid
                .filter(|id| !id.is_empty())
                .and_then(|id| {
                    ctx.runtimes
                        .find("dsh", id)
                        .or_else(|| {
                            let aliases = ctx.runtimes.expand_aliases(id, &[]);
                            ctx.runtimes.resolve_any("dsh", id, &aliases)
                        })
                        .filter(|local| {
                            ctx.runtimes
                                .snapshot(*local)
                                .is_some_and(|dto| dto["runtime"] == "dsh")
                        })
                })
        });
    let Some(local) = local else { return };
    let Ok(handle) = tokio::runtime::Handle::try_current() else { return };
    let request_id = request_id.to_owned();
    handle.spawn(async move {
        if let Err(error) = ctx
            .runtimes
            .command_direct(local, "forget_restart", json!({}), &request_id)
            .await
        {
            tracing::debug!(%error, session_id = local, "restart intent cleanup command skipped");
        }
    });
}

/// Children of an archived parent are done too, so they do not wait for the
/// idle timeout; the existing cascade archives them on the same pass.
pub fn note_archived(hub: &super::super::Hub) -> Result<bool> {
    let document = hub.store.document("workspaces")?;
    let lifecycle = hub.store.document(DOCUMENT)?;
    let archived: Vec<_> = archive_projection(&document["value"], &lifecycle["value"]).into_iter().collect();
    if archived.is_empty() {
        return Ok(false);
    }
    let archived: HashSet<String> = expand_ids(hub, &archived).into_iter().collect();
    let tree = hub.store.document(super::super::session_tree::DOCUMENT)?;
    let now = crate::now_ms();
    let inventory = read_inventory(hub, now, Inventory::Tree)?;
    let session_by_key: HashMap<&str, &Session> = inventory
        .sessions
        .iter()
        .flat_map(|session| {
            std::iter::once((session.id.as_str(), session))
                .chain(std::iter::once((session.native_id.as_str(), session)))
        })
        .filter(|(key, _)| !key.is_empty())
        .collect();
    let archived_at = |parent: &str| {
        inventory
            .sessions
            .iter()
            .filter(|session| session.state == State::Archived)
            .filter(|session| session.id == parent || session.native_id == parent)
            .map(|session| session.state_changed_at)
            .max()
            .unwrap_or(now)
    };
    let mut children = Vec::new();
    if let Some(links) = tree["value"]["links"].as_object() {
        for (child, row) in links {
            let Some(parent) = row["parent"].as_str().filter(|parent| archived.contains(*parent)) else {
                continue;
            };
            if let Some(session) = session_by_key.get(child.as_str()) {
                // A busy child keeps running; the archive cascade leaves it visible
                // instead of marking an active turn done.
                if !safe_to_close(session) {
                    continue;
                }
                // New work started after the parent archive outranks the cascade.
                if session.state == State::Active
                    && session.reactivated_at.is_some_and(|at| at >= archived_at(parent))
                {
                    continue;
                }
            }
            children.push(child.clone());
        }
    }
    if children.is_empty() {
        return Ok(false);
    }
    mark_done_inner(hub, &expand_ids(hub, &children))
}

/// One synchronous pass after a completion signal: archive-driven marks, then
/// the same background plan/apply that every other node runs.
pub fn settle(hub: &super::super::Hub) -> Result<Option<Value>> {
    if let Err(error) = note_archived(hub) {
        tracing::debug!(%error, "archive completion marks skipped");
    }
    maintain(hub)
}

/// Run `settle` off the HTTP thread and consume its release effects through
/// the existing runtime command mailbox.
pub async fn settle_after_completion(hub: &std::sync::Arc<super::super::Hub>) -> Option<Value> {
    let worker = hub.clone();
    let mut result = tokio::task::spawn_blocking(move || settle(&worker)).await.ok().and_then(|r| r.ok()).flatten()?;
    if let Some(ctx) = hub.ctx.upgrade() {
        let effects = result["effects"].as_array().cloned().unwrap_or_default();
        result["released"] = json!(release_processes(&ctx, &effects).await);
    }
    Some(result)
}

/// Backfill the state rows for workspaces written before the paired transaction
/// existed. The visible workspace membership is authoritative for old data.
fn repair_archive_membership(hub: &super::super::Hub, snapshot: &Snapshot, now: u64) -> Result<bool> {
    let archive: Vec<_> = workspace_archive_ids(&snapshot.workspaces["value"])
        .into_iter().map(str::to_owned).collect();
    let archive: HashSet<_> = expand_ids(hub, &archive).into_iter().collect();
    let mut states = snapshot.states.clone();
    for (id, row) in &mut states {
        if row.visibility == Visibility::Archived && !archive.contains(id.as_str()) {
            *row = StateRow { state_changed_at: now, reactivated_at: Some(now), ..Default::default() };
        }
    }
    for id in archive {
        let row = states.entry(id).or_default();
        if !matches!(row.state(), State::Archived | State::Purged) {
            row.visibility = Visibility::Archived;
            row.state_changed_at = now;
        }
    }
    if states == snapshot.states {
        return Ok(false);
    }
    hub.store.save_documents([
        (DOCUMENT, snapshot.revision, states_to_value(&states)),
        ("workspaces", snapshot.workspaces["revision"].as_u64().unwrap_or_default(), snapshot.workspaces["value"].clone()),
    ])?;
    Ok(true)
}

/// First background pass after start, then the steady interval.
pub const MAINTENANCE_DELAY: std::time::Duration = std::time::Duration::from_secs(1);
pub const MAINTENANCE_INTERVAL: std::time::Duration = std::time::Duration::from_secs(900);

/// Background pass, as the lifecycle settings allow: archive and release idle
/// processes and reclaim settled worktrees when automatic cleanup is enabled.
pub fn maintain(hub: &super::super::Hub) -> Result<Option<Value>> {
    #[cfg(test)]
    hub.maintenance_calls.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let now = crate::now_ms();
    // A process can stop after accepting input and before applying the wake.
    // The durable queue and projected runtime state recover those wakes.
    let mut snapshot = read_inventory(hub, now, Inventory::Background)?;
    let cursor = hub.ext.store.state("lifecycle_workspace_cursor")?.unwrap_or(Value::Null);
    // A legacy workspace-only write can race an already accepted assignment.
    // Only durable queued input can reverse that stale archive membership.
    let mut reactivated = false;
    for session in snapshot.sessions.iter().filter(|row| row.busy && row.state == State::Archived) {
        if hub.store.pending_count(&session.id)? > 0 {
            reactivated |= reactivate(hub, &session.id)?;
        }
    }
    if reactivated {
        snapshot = read_inventory(hub, now, Inventory::Background)?;
    }

    if cursor.is_null() && repair_archive_membership(hub, &snapshot, now)? {
        snapshot = read_inventory(hub, now, Inventory::Background)?;
    }
    // The workspace revision is durable. Keep the applied membership as well,
    // so a pin-only or layout edit does not replay old parent completions.
    let previous: HashSet<_> = cursor["archived"].as_array().into_iter().flatten()
        .filter_map(Value::as_str).collect();
    if !workspace_archive_ids(&snapshot.workspaces["value"]).is_subset(&previous) && note_archived(hub)? {
        snapshot = read_inventory(hub, now, Inventory::Background)?;
    }
    let planned = plan(&snapshot.sessions, &snapshot.policy, now, Mode::DryRun);
    let result = if has_work(&planned) {
        Some(execute(hub, Mode::Apply, true, super::super::integrations::settings(hub)?.worktree_auto_cleanup)?)
    } else {
        None
    };
    let archived = workspace_archive_ids(&snapshot.workspaces["value"]);
    if cursor["revision"] != snapshot.workspaces["revision"] || archived != previous {
        let mut archived: Vec<_> = archived.into_iter().collect();
        archived.sort_unstable();
        hub.ext.store.set_state("lifecycle_workspace_cursor", &json!({
            "revision": snapshot.workspaces["revision"],
            "archived": archived,
        }))?;
    }
    Ok(result)
}

pub(super) fn has_work(planned: &Plan) -> bool {
    planned
        .actions
        .iter()
        .any(|a| matches!(a.kind, ActionKind::Archive | ActionKind::ReleaseProcess | ActionKind::CleanupWorktree))
}

/// Explicitly release idle agent processes through the runtime command mailbox,
/// keeping the transcript and the lifecycle record (resumable).
pub async fn release_processes(ctx: &std::sync::Arc<crate::Ctx>, effects: &[Value]) -> Vec<Value> {
    let mut results = Vec::new();
    for effect in effects.iter().filter(|e| e["kind"] == "release_process") {
        let Some(session_id) = effect["session_id"].as_str() else { continue };
        // A DSH projection in the plan may now be represented by its
        // messaging registration. Resolve the owner before sending release.
        let id = session_id
            .strip_prefix("kode:runtime:gui:")
            .and_then(|n| n.parse::<u64>().ok())
            .or_else(|| ctx.runtimes.resolve_live("dsh", session_id, &[]));
        let Some(id) = id else { continue };
        let request_id = format!("lifecycle.release.{id}");
        // The reason travels through the runtime command mailbox so the exit
        // event can be told apart from a user closing a session.
        let result = ctx.runtimes.command_direct(id, "release", json!({"reason": "lifecycle"}), &request_id).await;
        results.push(match result {
            Ok(value) => json!({"session_id":effect["session_id"],"released":true,"result":value}),
            Err(error) => json!({"session_id":effect["session_id"],"released":false,"error":error.to_string()}),
        });
    }
    results
}

#[cfg(test)]
mod lock_tests {
    use super::*;
    use std::{sync::mpsc, thread, time::Duration};

    #[tokio::test]
    async fn workspace_attach_and_snapshot_do_not_wait_for_archive_write() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "archive-lock-test".into());
        let hub = super::super::super::Hub::open_with_agent_home(
            super::super::super::Config {
                node_id: "archive-lock-test".into(),
                database: dir.path().join("backend.sqlite"),
                peers: vec![],
            },
            &ctx,
            dir.path().join("agent-home"),
        ).unwrap();
        let doc = super::super::super::workspaces::ensure(&hub).unwrap();
        let mut value = doc["value"].clone();
        value["global"]["workspaceIds"] = json!(["fixture"]);
        value["tables"]["workspaces"] = json!({
            "fixture": { "path": dir.path(), "title": "Fixture", "sessionIds": [] },
        });
        let doc = hub.store.save_document("workspaces", doc["revision"].as_u64().unwrap(), value).unwrap();
        let mut value = doc["value"].clone();
        value["tables"]["workspaces"]["fixture"]["sessionIds"] = json!(["child"]);
        let revision = doc["revision"].as_u64().unwrap();

        let guard = ARCHIVE_WRITE.lock().unwrap_or_else(|error| error.into_inner());
        let (tx, rx) = mpsc::channel();
        let worker = thread::spawn(move || {
            let attached = save_workspace_archive(&hub, revision, value.clone()).unwrap();
            assert_eq!(attached["value"]["tables"]["workspaces"]["fixture"]["sessionIds"], json!(["child"]));
            assert!(save_workspace_archive(&hub, revision, value).is_err());
            let lifecycle = hub.store.document(DOCUMENT).unwrap();
            let stale = hub.store.save_documents_with_workspace_revision(
                [(DOCUMENT, lifecycle["revision"].as_u64().unwrap_or(0), states_to_value(&BTreeMap::new()))],
                Some(revision),
            ).unwrap_err();
            assert!(stale.to_string().contains("configuration changed"));
            assert_eq!(hub.store.document(DOCUMENT).unwrap(), lifecycle);
            execute_with_snapshot(&hub, Mode::Apply, false, false, |hub, now| {
                let snapshot = snapshot(hub, now)?;
                tx.send(()).unwrap();
                Ok(snapshot)
            }).unwrap();
        });
        let scanned = rx.recv_timeout(Duration::from_secs(5));
        drop(guard);
        worker.join().unwrap();
        scanned.expect("attach and snapshot must complete while ARCHIVE_WRITE is held");
    }
}
