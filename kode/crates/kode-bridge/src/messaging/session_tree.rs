//! Parent/child links between conversations.
//!
//! A conversation started by another one — a helper from `kode_sessions_create`,
//! a session doing a board task, a watch run — is remembered in the
//! `session-tree` workbench document as
//! `{links: {<child key>: {parent, kind, title, created, child_node_id?, child_id?, parent_id?, agent?, model?}}}`.
//! Keys are session principals or aliases (`session-…`, `kode:runtime:gui:<id>`,
//! a native uuid); `child_id`/`parent_id` are public session ids when known.
//!
//! [`project`] resolves links against the listed sessions and adds
//! `parent_session_id` (public id) and `child_kind` (`helper` | `subtask` |
//! `watch`) to each child DTO. Each child is itself a full session, so the tree
//! nests to any depth.

use std::collections::{HashMap, HashSet};

use serde_json::{json, Value};

use super::Store;

pub(crate) const DOCUMENT: &str = "session-tree";
const MAX_LINKS: usize = 2000;
pub(crate) const KINDS: [&str; 3] = ["helper", "subtask", "watch"];

pub(crate) struct Link<'a> {
    pub child: &'a str,
    pub child_id: Option<u64>,
    /// Node hosting the child. `None` means this node; the field keeps the
    /// shape valid for cross-device links without changing the wire format.
    pub child_node_id: Option<&'a str>,
    pub parent: &'a str,
    pub parent_id: Option<u64>,
    pub kind: &'a str,
    pub title: &'a str,
    pub agent: Option<&'a str>,
    pub model: Option<&'a str>,
}

/// Remember `link`. Retrying an unchanged link does not rewrite `created` or
/// bump the document revision. Keep execution hints when a task relinks the child.
/// A helper link never replaces a more specific one (subtask, watch) to the
/// same parent.
#[cfg(test)]
pub(crate) fn link(store: &Store, link: Link) {
    for _ in 0..4 {
        let Ok(document) = store.document(DOCUMENT) else { return };
        let Some(value) = linked_value(document["value"].clone(), &link) else { return };
        match store.save_document(DOCUMENT, document["revision"].as_u64().unwrap_or(0), value) {
            Ok(_) => return,
            Err(error) => tracing::debug!(%error, "session-tree link retry"),
        }
    }
}

fn linked_value(mut value: Value, link: &Link<'_>) -> Option<Value> {
    if link.child.is_empty() || link.parent.is_empty() || link.child == link.parent || !KINDS.contains(&link.kind) {
        return None;
    }
    if !value["links"].is_object() {
        value = json!({"version": 1, "links": {}});
    }
    let links = value["links"].as_object_mut().expect("links is an object");
    let title = link.title.chars().take(200).collect::<String>();
    let prior = links.get(link.child);
    if let Some(prior) = prior {
        if link.kind == "helper" && prior["kind"] != "helper" && prior["parent"] == link.parent {
            return None;
        }
    }
    let same_relation = prior.is_some_and(|p| p["parent"] == link.parent && p["kind"] == link.kind
        && p["title"] == title && p["child_node_id"].as_str() == link.child_node_id);
    let created = prior.filter(|_| same_relation).and_then(|p| p["created"].as_u64()).unwrap_or_else(crate::now_ms);
    let mut row = json!({"parent": link.parent, "kind": link.kind, "title": title, "created": created});
    if let Some(node) = link.child_node_id {
        row["child_node_id"] = json!(node);
    }
    if let Some(id) = link.child_id.or_else(|| prior.and_then(|p| p["child_id"].as_u64())) {
        row["child_id"] = json!(id);
    }
    if let Some(id) = link.parent_id.or_else(|| prior.filter(|p| p["parent"] == link.parent).and_then(|p| p["parent_id"].as_u64())) {
        row["parent_id"] = json!(id);
    }
    for (key, input, max) in [("agent", link.agent, 200), ("model", link.model, 256)] {
        if let Some(value) = input.map(str::trim).filter(|s| !s.is_empty()).or_else(|| prior.and_then(|p| p[key].as_str())) {
            row[key] = json!(value.chars().take(max).collect::<String>());
        }
    }
    if prior == Some(&row) {
        return None;
    }
    links.insert(link.child.to_owned(), row);
    if links.len() > MAX_LINKS {
        let mut by_age: Vec<(String, u64)> = links.iter().map(|(k, v)| (k.clone(), v["created"].as_u64().unwrap_or(0))).collect();
        by_age.sort_by_key(|(_, created)| *created);
        for (key, _) in by_age.into_iter().take(links.len() - MAX_LINKS) {
            links.remove(&key);
        }
    }
    Some(value)
}

pub(super) fn register_child_session(
    hub: &super::Hub,
    link: Link<'_>,
    bot_id: Option<&str>,
) -> anyhow::Result<String> {
    let remote = link.child_node_id.filter(|node| !hub.is_local_node(Some(node)));
    let legacy_local_id = if remote.is_none() {
        link.child.split_once(':').and_then(|(node, id)| {
            hub.is_local_node(Some(node)).then(|| id.parse::<u64>().ok()).flatten()
        })
    } else {
        None
    };

    let dto = if remote.is_none() {
        hub.ctx.upgrade().and_then(|ctx| {
            let id = link.child_id.or(legacy_local_id).or_else(|| {
                if let Some(id) = link.child.parse::<u64>().ok().filter(|id| ctx.runtimes.contains(*id)) {
                    return Some(id);
                }
                let aliases = super::ext::session_tools::session_keys(hub, link.child);
                ctx.runtimes.resolve_any("dsh", link.child, &aliases)
            })?;
            ctx.runtimes.snapshot(id)
        })
    } else {
        None
    };
    let dto = dto.as_ref().unwrap_or(&Value::Null);
    let runtime_key = dto["runtime_session_id"].as_str().filter(|key| super::model::valid_id(key));
    anyhow::ensure!(legacy_local_id.is_none() || runtime_key.is_some(), "local child public id has no published runtime identity");
    let child = match remote {
        Some(node) => format!("{node}:{}", link.child),
        None => runtime_key.unwrap_or(link.child).to_owned(),
    };
    anyhow::ensure!(
        super::model::valid_id(link.child) && super::model::valid_id(link.parent) && KINDS.contains(&link.kind),
        "invalid child relationship"
    );
    let mut link = Link { child: &child, child_node_id: remote, ..link };
    if remote.is_none() {
        link.child_id = link.child_id.or_else(|| dto["id"].as_u64());
        link.agent = link.agent.or_else(|| dto["agent"].as_str()).or_else(|| dto["backend_key"].as_str());
        link.model = link.model.or_else(|| dto["model"].as_str());
        anyhow::ensure!(!hub.ctx.upgrade().is_some_and(|ctx| {
            super::ext::session_tools::is_partner_main(hub, &ctx, &child, link.child_id)
        }), "a partner main conversation cannot be linked as a child");
    }
    anyhow::ensure!(link.child != link.parent, "a conversation cannot be its own child");
    let _gate = hub.gate.lock();
    let tree = hub.store.document(DOCUMENT)?;
    let mut edits = Vec::new();
    if let Some(value) = linked_value(tree["value"].clone(), &link) {
        edits.push((DOCUMENT, tree["revision"].as_u64().unwrap_or(0), value));
    }
    if let Some(id) = bot_id.filter(|_| remote.is_none()) {
        let (revision, mut roster) = super::bots::roster(hub)?;
        if roster.adopted.get(&child).is_none_or(|owner| owner != id) {
            super::bots::apply(&mut roster, super::bots::Change::Adopt {
                session: child.clone(), id: Some(id.to_owned()),
            }, crate::now_ms())?;
            edits.push((super::bots::DOCUMENT, revision, serde_json::to_value(roster)?));
        }
    }
    if !edits.is_empty() {
        hub.store.save_documents(edits)?;
    }
    Ok(child)
}

/// Complete an edge whose runtime published after the task was linked.
pub(super) fn set_child_identity(
    hub: &super::Hub,
    child: &str,
    canonical: &str,
    id: u64,
    dto: Option<&Value>,
) -> anyhow::Result<()> {
    let _gate = hub.gate.lock();
    let mut tree = hub.store.document(DOCUMENT)?;
    let mut edits = Vec::new();
    if let Some(links) = tree["value"]["links"].as_object_mut() {
        if let Some(mut row) = links.get(child).filter(|row| row["child_node_id"].is_null()).cloned() {
            row["child_id"] = json!(id);
            if let Some(dto) = dto {
                if let Some(agent) = dto["agent"].as_str().filter(|agent| !agent.is_empty()).or_else(|| dto["backend_key"].as_str()) {
                    row["agent"] = json!(agent);
                }
                if let Some(model) = dto["model"].as_str() {
                    row["model"] = json!(model);
                }
            }
            links.remove(child);
            let edge = links.entry(canonical.to_owned()).or_insert(row);
            edge["child_id"] = json!(id);
            edits.push((DOCUMENT, tree["revision"].as_u64().unwrap_or(0), tree["value"].take()));
        }
    }
    if child != canonical {
        let (revision, mut roster) = super::bots::roster(hub)?;
        if let Some(owner) = roster.adopted.remove(child) {
            if !roster.adopted.contains_key(canonical) {
                super::bots::apply(&mut roster, super::bots::Change::Adopt {
                    session: canonical.to_owned(), id: Some(owner),
                }, crate::now_ms())?;
            }
            edits.push((super::bots::DOCUMENT, revision, serde_json::to_value(roster)?));
        }
    }
    if !edits.is_empty() {
        hub.store.save_documents(edits)?;
    }
    Ok(())
}

/// Resolve provisional edges from runtime publication independently of task kind.
pub(crate) fn publish_child_identities(
    hub: &super::Hub,
    identities: &[(u64, String, Vec<String>)],
) -> anyhow::Result<()> {
    let tree = hub.store.document(DOCUMENT)?;
    let Some(links) = tree["value"]["links"].as_object() else { return Ok(()) };
    let mut keys = std::collections::HashMap::new();
    let mut public = std::collections::HashMap::new();
    for (id, canonical, aliases) in identities {
        public.insert(*id, (*id, canonical));
        for key in aliases {
            keys.entry(key.as_str()).or_insert((*id, canonical));
        }
    }
    let ctx = hub.ctx.upgrade();
    for (child, row) in links {
        if !row["child_node_id"].is_null() {
            continue;
        }
        let id = row["child_id"].as_u64();
        let Some(&(id, canonical)) = id.and_then(|id| public.get(&id)).or_else(|| keys.get(child.as_str())) else {
            continue;
        };
        if child != canonical || row["child_id"].as_u64() != Some(id) {
            let dto = ctx.as_ref().and_then(|ctx| ctx.runtimes.snapshot(id));
            set_child_identity(hub, child, canonical, id, dto.as_ref())?;
        }
    }
    Ok(())
}

pub(super) fn edit_links(
    store: &Store,
    mut edit: impl FnMut(&mut serde_json::Map<String, Value>) -> bool,
) -> bool {
    for _ in 0..4 {
        let Ok(mut document) = store.document(DOCUMENT) else { return false };
        let Some(links) = document["value"]["links"].as_object_mut() else { return true };
        if !edit(links) {
            return true;
        }
        let revision = document["revision"].as_u64().unwrap_or(0);
        if store.save_document(DOCUMENT, revision, document["value"].take()).is_ok() {
            return true;
        }
    }
    false
}

/// Forget child links by key. Idempotent and revision-checked like [`link`];
/// used when a resumed main conversation heals a stale self-referential edge.
pub(crate) fn unlink(store: &Store, keys: &[String]) {
    if keys.is_empty() {
        return;
    }
    for _ in 0..4 {
        let Ok(document) = store.document(DOCUMENT) else { return };
        let revision = document["revision"].as_u64().unwrap_or(0);
        let mut value = document["value"].clone();
        let Some(links) = value["links"].as_object_mut() else { return };
        let before = links.len();
        for key in keys {
            links.remove(key);
        }
        if links.len() == before {
            return;
        }
        match store.save_document(DOCUMENT, revision, value) {
            Ok(_) => return,
            Err(error) => tracing::debug!(%error, "session-tree unlink retry"),
        }
    }
}

/// Follow local delegation links across aliases. A multi-session cycle has no root.
pub(crate) fn resolve_root(
    session: &str,
    tree_doc: &Value,
    aliases: &HashMap<String, HashSet<String>>,
) -> Option<String> {
    let mut root = session.to_owned();
    let Some(links) = tree_doc.pointer("/value/links").and_then(Value::as_object) else {
        return Some(root);
    };
    let mut seen = HashSet::new();
    let expand = |key: &str| {
        let mut keys = super::bot_prompt::expand_session_key(key, aliases);
        if let Some(id) = public_id(key) {
            for alias in [id.to_string(), format!("kode:runtime:gui:{id}")] {
                for key in super::bot_prompt::expand_session_key(&alias, aliases) {
                    if !keys.contains(&key) {
                        keys.push(key);
                    }
                }
            }
        }
        keys
    };
    let mut keys = expand(session);
    loop {
        seen.extend(keys.iter().cloned());
        let local = |row: &&Value| row["child_node_id"].is_null()
            && row["kind"].as_str().is_some_and(|kind| KINDS.contains(&kind));
        let row = links.get(&root).filter(local)
            .or_else(|| keys.iter().filter_map(|key| links.get(key)).find(local))
            .or_else(|| {
                // Public IDs are usable on their own for rows without a published identity.
                if keys.iter().any(|key| public_id(key).is_none()) {
                    return None;
                }
                links.values().filter(local).find(|row| {
                    row["child_id"].as_u64().is_some_and(|id| keys.iter().any(|key| public_id(key) == Some(id)))
                })
            });
        let parent = row.and_then(|row| {
            row["parent"].as_str().filter(|key| !key.is_empty()).map(str::to_owned)
                .or_else(|| row["parent_id"].as_u64().map(|id| id.to_string()))
        });
        let Some(parent) = parent else { return Some(root) };
        let parent_keys = expand(&parent);
        if parent_keys.iter().any(|key| keys.contains(key)) {
            return Some(root);
        }
        if parent_keys.iter().any(|key| seen.contains(key)) {
            return None;
        }
        root = parent;
        keys = parent_keys;
    }
}

pub(crate) fn public_id(key: &str) -> Option<u64> {
    key.strip_prefix("kode:runtime:gui:").unwrap_or(key).parse().ok()
}

/// Add `parent_session_id` / `child_kind` to the DTOs of linked children.
/// `keys[i]` are the principals and aliases of `snapshots[i]`.
pub(crate) fn project(
    snapshots: &mut [Value],
    keys: &[Vec<String>],
    tree_doc: &Value,
    main_aliases: &HashMap<String, HashSet<String>>,
    activity: &HashMap<u64, crate::runtime::Activity>,
    archived: &HashSet<String>,
    directory: &HashMap<String, u64>,
) {
    let Some(links) = tree_doc.get("value").and_then(|v| v.get("links")).and_then(Value::as_object) else { return };
    if links.is_empty() {
        return;
    }
    let mut owner: HashMap<&str, u64> = HashMap::new();
    let mut main_owner: HashMap<&str, u64> = HashMap::new();
    let mut ids: Vec<Option<u64>> = Vec::with_capacity(snapshots.len());
    for (index, snapshot) in snapshots.iter().enumerate() {
        let id = snapshot["dto"]["id"].as_u64().or_else(|| snapshot["local_id"].as_u64());
        ids.push(id);
        if let Some(id) = id {
            for key in keys.get(index).into_iter().flatten() {
                owner.entry(key.as_str()).or_insert(id);
            }
            let dto = &snapshot["dto"];
            if dto["bot_kind"] == "main" {
                if let Some(aliases) = dto["bot_id"].as_str().and_then(|bot| main_aliases.get(bot)) {
                    main_owner.extend(aliases.iter().map(|alias| (alias.as_str(), id)));
                }
            }
        }
    }
    let mut by_child_id: HashMap<u64, Vec<_>> = HashMap::new();
    for (child, row) in links {
        if let Some(id) = row["child_id"].as_u64() {
            by_child_id.entry(id).or_default().push((child, row));
        }
    }
    for (index, snapshot) in snapshots.iter_mut().enumerate() {
        let Some(id) = ids[index] else { continue };
        let row = keys
            .get(index)
            .into_iter()
            .flatten()
            .find_map(|key| links.get(key))
            .or_else(|| {
                let identities = ["session_uuid", "runtime_session_id", "native_thread_id"]
                    .iter()
                    .filter_map(|field| snapshot["dto"][*field].as_str())
                    .filter(|key| !key.is_empty() && !key.bytes().all(|byte| byte.is_ascii_digit()))
                    .collect::<Vec<_>>();
                by_child_id.get(&id)?.iter().find_map(|(child, row)| {
                    (identities.is_empty() || identities.contains(&child.as_str())
                        || child.as_str() == id.to_string()
                        || child.as_str() == format!("kode:runtime:gui:{id}") && snapshot["dto"]["runtime"] == "gui")
                        .then_some(*row)
                })
            });
        let Some(row) = row else { continue };
        let parent = row["parent"].as_str().and_then(|key| main_owner.get(key).or_else(|| directory.get(key)).or_else(|| owner.get(key)).copied()).or_else(|| {
            let id = row["parent_id"].as_u64()?;
            let key = id.to_string();
            Some(main_owner.get(&*key).or_else(|| directory.get(&key)).copied().unwrap_or(id))
        });
        let Some(parent) = parent.filter(|parent| *parent != id) else { continue };
        let dto = &mut snapshot["dto"];
        dto["parent_session_id"] = json!(parent);
        dto["child_kind"] = row["kind"].clone();
        let title = dto["title"].as_str().filter(|s| !s.trim().is_empty()).or_else(|| row["title"].as_str());
        if let Some(intent) = title.and_then(crate::session_naming::intent_of) {
            dto["intent"] = json!(intent);
        }
        // Shared child-session view: real activity, archive state and the
        // recent-turn window. Consumers must not invent their own clocks.
        let act = activity.get(&id).copied().unwrap_or_default();
        if act.started_at > 0 {
            dto["child_started_at"] = json!(act.started_at);
        }
        if act.last_active_at > 0 {
            dto["child_last_active_at"] = json!(act.last_active_at);
        }
        if let Some(floor) = activity.get(&parent).and_then(|a| a.recent_turn_floor) {
            dto["child_recent_floor"] = json!(floor);
        }
        let is_archived = archived.contains(&id.to_string())
            || keys.get(index).into_iter().flatten().any(|key| archived.contains(key));
        dto["child_archived"] = json!(is_archived);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_root_walks_one_or_more_delegation_links() {
        let tree = json!({"value": {"links": {
            "B": {"parent": "A", "kind": "helper"},
            "C": {"parent": "B", "kind": "subtask"}
        }}});
        for child in ["A", "B", "C"] {
            assert_eq!(resolve_root(child, &tree, &HashMap::new()).as_deref(), Some("A"));
        }
        assert_eq!(resolve_root("isolated", &tree, &HashMap::new()).as_deref(), Some("isolated"));
    }

    #[test]
    fn resolve_root_follows_runtime_and_public_id_aliases() {
        let aliases = super::super::bot_prompt::build_session_aliases(&Value::Null, &[
            json!({"local_id": 20, "dto": {"session_uuid": "uuid-B", "runtime_session_id": "session-B"}}),
            json!({"local_id": 30, "dto": {"session_uuid": "uuid-C", "runtime_session_id": "session-C"}}),
        ]);
        let tree = json!({"value": {"links": {
            "session-B": {"parent": "kode:runtime:gui:10", "kind": "helper"},
            "uuid-C": {"parent": "uuid-B", "kind": "subtask"},
            "kode:runtime:gui:10": {"parent_id": 1, "kind": "watch"}
        }}});
        for child in ["10", "session-B", "30", "session-C"] {
            assert_eq!(resolve_root(child, &tree, &aliases).as_deref(), Some("1"));
        }
    }

    #[test]
    fn resolve_root_rejects_cycles_and_ignores_self_links() {
        let tree = json!({"value": {"links": {
            "A": {"parent": "B", "kind": "helper"},
            "B": {"parent": "A", "kind": "subtask"},
            "C": {"parent": "B", "kind": "watch"},
            "10": {"parent": "kode:runtime:gui:10", "kind": "helper"},
            "remote:other": {"parent": "A", "child_id": 20, "child_node_id": "remote", "kind": "subtask"}
        }}});
        for child in ["A", "B", "C"] {
            assert_eq!(resolve_root(child, &tree, &HashMap::new()), None);
        }
        assert_eq!(resolve_root("10", &tree, &HashMap::new()).as_deref(), Some("10"));
        assert_eq!(resolve_root("20", &tree, &HashMap::new()).as_deref(), Some("20"));
    }

    #[test]
    fn links_persist_and_project_parent_ids_across_aliases() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(&dir.path().join("workbench.sqlite"), "node-a").unwrap();
        link(&store, Link { child: "session-child", child_id: None, child_node_id: None, parent: "kode:runtime:gui:7", parent_id: None, kind: "subtask", title: "Fix", agent: None, model: None });
        // A later helper link from the same parent keeps the task's kind.
        link(&store, Link { child: "session-child", child_id: None, child_node_id: None, parent: "kode:runtime:gui:7", parent_id: None, kind: "helper", title: "Fix", agent: None, model: None });
        link(&store, Link { child: "session-watch", child_id: Some(12), child_node_id: None, parent: "missing", parent_id: Some(7), kind: "watch", title: "Daily", agent: None, model: None });
        let document = store.document(DOCUMENT).unwrap();
        assert_eq!(document["value"]["links"]["session-child"]["kind"], "subtask");

        let mut snapshots = vec![
            json!({"local_id": 7, "dto": {"id": 7}}),
            json!({"local_id": 9, "dto": {"id": 9}}),
            json!({"local_id": 12, "dto": {"id": 12}}),
            json!({"local_id": 13, "dto": {"id": 13}}),
        ];
        let keys = vec![
            vec!["kode:runtime:gui:7".to_string()],
            vec!["session-child".to_string()],
            vec!["session-other".to_string()],
            vec![],
        ];
        project(&mut snapshots, &keys, &document, &HashMap::new(), &HashMap::new(), &HashSet::new(), &HashMap::new());
        assert_eq!(snapshots[1]["dto"]["parent_session_id"], 7);
        assert_eq!(snapshots[1]["dto"]["child_kind"], "subtask");
        assert_eq!(snapshots[2]["dto"]["parent_session_id"], 7);
        assert_eq!(snapshots[2]["dto"]["child_kind"], "watch");
        assert!(snapshots[0]["dto"]["parent_session_id"].is_null());
        assert!(snapshots[3]["dto"]["parent_session_id"].is_null());
    }

    #[test]
    fn numeric_child_fallback_rejects_conflicting_stable_identity() {
        let tree = json!({"value": {"links": {
            "session-old": {"parent_id": 7, "child_id": 12, "kind": "helper"},
            "session-alias": {"parent_id": 7, "child_id": 13, "kind": "subtask"},
            "14": {"parent_id": 7, "child_id": 14, "kind": "watch"}
        }}});
        let mut snapshots = [
            json!({"dto": {"id": 12, "session_uuid": "session-new"}}),
            json!({"dto": {"id": 13, "runtime_session_id": "session-current"}}),
            json!({"dto": {"id": 14, "runtime_session_id": "session-numeric-link"}}),
        ];
        let keys = [vec![], vec!["session-alias".into()], vec![]];
        project(&mut snapshots, &keys, &tree, &HashMap::new(), &HashMap::new(), &HashSet::new(), &HashMap::new());
        assert!(snapshots[0]["dto"]["parent_session_id"].is_null());
        assert!(snapshots[0]["dto"]["child_kind"].is_null());
        assert_eq!(snapshots[1]["dto"]["parent_session_id"], 7);
        assert_eq!(snapshots[2]["dto"]["child_kind"], "watch");
    }

    #[test]
    fn canonical_bot_main_owns_links_from_stale_aliases() {
        let mut snapshots = [
            json!({"dto": {"id": 7, "status": "exited"}}),
            json!({"dto": {"id": 8, "bot_id": "fox", "bot_kind": "main"}}),
            json!({"dto": {"id": 9}}),
            json!({"dto": {"id": 10}}),
        ];
        let keys = [
            vec!["old-main".into(), "7".into()],
            vec!["new-main".into()],
            vec!["child".into()],
            vec!["other".into()],
        ];
        let document = json!({"value": {"links": {
            "child": {"parent": "old-main", "kind": "helper"},
            "other": {"parent": "unknown", "parent_id": 7, "kind": "subtask"}
        }}});
        let aliases = HashMap::from([("fox".into(), HashSet::from(["old-main".into(), "7".into()]))]);
        let activity = HashMap::from([
            (7, crate::runtime::Activity { recent_turn_floor: Some(100), ..Default::default() }),
            (8, crate::runtime::Activity { recent_turn_floor: Some(2_000), ..Default::default() }),
            (9, crate::runtime::Activity { started_at: 200, last_active_at: 900, ..Default::default() }),
        ]);
        project(&mut snapshots, &keys, &document, &aliases, &activity, &HashSet::new(), &HashMap::new());
        assert_eq!(snapshots[2]["dto"]["parent_session_id"], 8);
        assert_eq!(snapshots[3]["dto"]["parent_session_id"], 8);
        assert_eq!(snapshots[2]["dto"]["child_recent_floor"], 2_000);
        assert_eq!(snapshots[2]["dto"]["child_last_active_at"], 900);
    }

    #[test]
    fn projection_exports_shared_child_activity_and_archive_state() {
        let store_dir = tempfile::tempdir().unwrap();
        let store = Store::open(&store_dir.path().join("workbench.sqlite"), "node-a").unwrap();
        link(&store, Link { child: "session-child", child_id: None, child_node_id: None,
            parent: "session-parent", parent_id: None, kind: "helper", title: "调研-构建耗时", agent: None, model: None });
        let document = store.document(DOCUMENT).unwrap();
        let activity = HashMap::from([
            (7u64, crate::runtime::Activity { started_at: 1_000, last_active_at: 5_000, recent_turn_floor: Some(2_000) }),
            (9u64, crate::runtime::Activity { started_at: 500, last_active_at: 9_000, recent_turn_floor: None }),
        ]);
        let mut snapshots = vec![
            json!({"local_id": 7, "dto": {"id": 7}}),
            json!({"local_id": 9, "dto": {"id": 9}}),
        ];
        let keys = vec![vec!["session-parent".to_string()], vec!["session-child".to_string()]];
        project(&mut snapshots, &keys, &document, &HashMap::new(), &activity, &HashSet::new(), &HashMap::new());
        let mut single = [json!({"local_id":9,"dto":{"id":9}})];
        project(&mut single, &keys[1..], &document, &HashMap::new(), &activity,
            &HashSet::new(), &HashMap::from([("session-parent".to_owned(), 7)]));
        assert_eq!(single[0]["dto"]["parent_session_id"], 7);
        assert_eq!(single[0]["dto"]["intent"], "audit");
        assert_eq!(single[0]["dto"]["child_recent_floor"], 2_000);
        let child = &snapshots[1]["dto"];
        assert_eq!(child["parent_session_id"], 7);
        assert_eq!(child["child_started_at"], 500);
        assert_eq!(child["child_last_active_at"], 9_000);
        assert_eq!(child["child_recent_floor"], 2_000, "the parent's previous turn start");
        assert_eq!(child["child_archived"], false);
        project(&mut snapshots, &keys, &document, &HashMap::new(), &activity, &HashSet::from(["session-child".to_string()]), &HashMap::new());
        assert_eq!(snapshots[1]["dto"]["child_archived"], true);
        // Without a runtime log there is no duration to display.
        let mut empty = vec![json!({"local_id": 9, "dto": {"id": 9}})];
        project(&mut empty, &keys, &document, &HashMap::new(), &HashMap::new(), &HashSet::new(), &HashMap::new());
        assert!(empty[0]["dto"]["child_started_at"].is_null());
        assert!(empty[0]["dto"]["child_last_active_at"].is_null());
        assert!(empty[0]["dto"]["child_recent_floor"].is_null());
    }

    #[test]
    fn unlink_drops_only_the_requested_edges_and_is_idempotent() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(&dir.path().join("workbench.sqlite"), "node-a").unwrap();
        for child in ["session-main", "session-child", "session-watch"] {
            link(&store, Link { child, child_id: None, child_node_id: None,
                parent: "session-old", parent_id: None, kind: "helper", title: "T", agent: None, model: None });
        }
        let revision = store.document(DOCUMENT).unwrap()["revision"].as_u64().unwrap();
        unlink(&store, &["session-main".to_owned()]);
        let document = store.document(DOCUMENT).unwrap();
        assert!(document["value"]["links"]["session-main"].is_null());
        assert_eq!(document["value"]["links"]["session-child"]["kind"], "helper");
        assert_eq!(document["value"]["links"]["session-watch"]["kind"], "helper");
        assert_eq!(document["revision"].as_u64().unwrap(), revision + 1);
        unlink(&store, &["session-main".to_owned()]);
        assert_eq!(store.document(DOCUMENT).unwrap()["revision"].as_u64().unwrap(), revision + 1, "idempotent");
    }

    #[test]
    fn link_is_idempotent_and_subtask_upgrades_a_prior_helper() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(&dir.path().join("workbench.sqlite"), "node-a").unwrap();
        let args = |kind| Link { child: "session-helper", child_id: None, child_node_id: None,
            parent: "session-parent", parent_id: None, kind, title: "调研", agent: None, model: None };
        let helper = || Link { agent: Some("Worker"), model: Some("fixture-model"), ..args("helper") };
        link(&store, helper());
        let first = store.document(DOCUMENT).unwrap();
        link(&store, helper());
        assert_eq!(store.document(DOCUMENT).unwrap(), first, "a retried link must not rewrite the document");
        // helper → subtask upgrades (dsh writes its link before bot-tasks).
        link(&store, args("subtask"));
        let upgraded = store.document(DOCUMENT).unwrap();
        assert_eq!(upgraded["value"]["links"]["session-helper"]["kind"], "subtask");
        assert_eq!(upgraded["value"]["links"]["session-helper"]["agent"], "Worker");
        assert_eq!(upgraded["value"]["links"]["session-helper"]["model"], "fixture-model");
        assert_eq!(upgraded["value"]["links"].as_object().unwrap().len(), 1);
        link(&store, args("helper"));
        assert_eq!(store.document(DOCUMENT).unwrap(), upgraded, "helper must not downgrade a subtask");
        // A remote child keeps its node id in the same document shape.
        link(&store, Link { child: "node-b:session-remote", child_id: None, child_node_id: Some("node-b"),
            parent: "session-parent", parent_id: None, kind: "helper", title: "远程", agent: None, model: None });
        assert_eq!(store.document(DOCUMENT).unwrap()["value"]["links"]["node-b:session-remote"]["child_node_id"], "node-b");
    }
}

pub(super) fn local_parent<'a>(links: &'a Value, child: &str) -> Option<&'a str> {
    let row = links.get(child).or_else(|| {
        let id = child.strip_prefix("kode:runtime:gui:").unwrap_or(child).parse::<u64>().ok()?;
        links.as_object()?.values().find(|row| row["child_id"].as_u64() == Some(id)
            && row["child_node_id"].is_null())
    })?;
    row["child_node_id"].is_null().then(|| row["parent"].as_str()).flatten()
}

pub(super) fn depth<'a>(links: &'a Value, mut child: &'a str) -> usize {
    let mut seen = HashSet::new();
    while let Some(parent) = local_parent(links, child) {
        if !seen.insert(child) {
            return usize::MAX;
        }
        child = parent;
    }
    seen.len()
}

pub(super) fn active_role_children(
    hub: &super::Hub,
    links: &Value,
    parents: &[String],
    role: &str,
    exclude: Option<&str>,
) -> anyhow::Result<usize> {
    use super::session_lifecycle::{self, State};
    let document = hub.store.document(session_lifecycle::DOCUMENT)?;
    let states = session_lifecycle::state_document(&document["value"]);
    let mut count = 0;
    for session in hub.store.sessions()?.into_iter().filter(|session| session.online) {
        let id = &session.address.session_id;
        if Some(id.as_str()) == exclude
            || !local_parent(links, id).is_some_and(|parent| parents.iter().any(|key| key == parent))
            || states.get(id).is_some_and(|row| matches!(row.state(), State::Done | State::Archived | State::Purged))
        {
            continue;
        }
        if hub.ext.store.state(&format!("role_session:{id}"))?
            .is_some_and(|metadata| metadata["roleId"] == role)
        {
            count += 1;
        }
    }
    Ok(count)
}
