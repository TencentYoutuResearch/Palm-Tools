//! Canonical Kode workspace catalog. Both frontends use this one SQLite document;
//! a workspace belongs to the node that resolves its filesystem path.
use super::Hub;
use anyhow::{bail, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::HashSet, path::Path, sync::Arc};
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag="action", rename_all="kebab-case", deny_unknown_fields)]
pub enum Command {
    AgentConfiguration,
    DelegationConfiguration { offset: Option<usize>, revision: Option<u64> },
    SessionCatalog { offset: usize },
    SessionImage { message_id: String, id: String, offset: u64 },
    ArchiveSession { source_session: String, session_id: String, completion: Option<super::session_archive::Completion> },
    RestoreSession { session_id: String },
    ArchiveProjection,
    ResolveSessionAliases { session_id: String },
    List,
    Create { path: String, title: Option<String> },
    Rename { id: String, title: String },
    Delete { id: String },
}
impl Command {
    pub(super) fn local_only(&self) -> bool {
        matches!(self, Self::RestoreSession { .. } | Self::ArchiveProjection | Self::ResolveSessionAliases { .. })
    }
}

fn stamp() -> String { chrono::DateTime::<chrono::Utc>::from_timestamp_millis(super::model::now() as i64).unwrap().to_rfc3339() }
fn initial() -> Value { json!({"version":2,"tables":{"workspaces":{}},"global":{"initialized":true,"workspaceIds":[],"archivedSessionIds":[],"pinnedSessionIds":[]}}) }
fn state_path() -> Option<std::path::PathBuf> { std::env::var_os("KODE_GUI_STATE_PATH").map(Into::into).or_else(|| dirs::config_dir().map(|path| path.join("kode/state.json"))) }
pub(super) fn canonical(path: &str) -> Result<String> {
    if path.len()>4096 || !Path::new(path).is_absolute() { bail!("workspace path must be an absolute directory on this node") }
    // Windows canonicalize yields `\\?\C:\...`; cmd.exe-run CLIs reject that cwd and fall back to C:\Windows.
    let path=kode_core::pty::simplify_windows_path(&std::fs::canonicalize(path)?);
    if !path.is_dir() { bail!("workspace path is not a directory") }
    Ok(path.to_string_lossy().into())
}
pub(super) fn title(value: &str) -> Result<String> { let value=value.trim(); if value.is_empty() || value.len()>512 { bail!("workspace title must contain 1–512 bytes") }; Ok(value.into()) }
fn simplified(path: &str) -> String { kode_core::pty::simplify_windows_path(Path::new(path)).to_string_lossy().into() }
/// Rewrites catalog rows registered before verbatim prefixes were stripped.
fn simplify_paths(value: &mut Value) {
    for row in value["tables"]["workspaces"].as_object_mut().unwrap().values_mut() {
        if let Some(path)=row["path"].as_str().map(simplified) { row["path"]=json!(path) }
    }
}
fn insert(value: &mut Value, path: String, name: Option<String>) -> Result<String> {
    if let Some((id,_))=value["tables"]["workspaces"].as_object().unwrap().iter().find(|(_,row)| row["path"].as_str().map(simplified).as_deref()==Some(&path)) { return Ok(id.clone()) }
    let id=uuid::Uuid::new_v4().to_string();
    let name=title(&name.unwrap_or_else(|| Path::new(&path).file_name().unwrap_or_default().to_string_lossy().into()))?;
    let now=stamp();
    value["tables"]["workspaces"][&id]=json!({"path":path,"title":name,"sessionIds":[],"createdAt":now,"updatedAt":now});
    value["global"]["workspaceIds"].as_array_mut().unwrap().insert(0,json!(id));
    Ok(id)
}
pub(super) fn ensure(hub: &Hub) -> Result<Value> {
    let current=hub.store.document("workspaces")?;
    if !current["value"].is_null() { return Ok(current) }
    let mut value=initial();
    // One-time ownership transfer of Kode's existing GUI directory references.
    // There is no runtime state.json fallback once the catalog has been created.
    let index=hub.store.document("session-index")?;
    let legacy=state_path().and_then(|path| std::fs::read(path).ok()).and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok()).unwrap_or(json!({}));
    let gui=index.pointer("/value/gui").unwrap_or(&legacy);
    let mut paths=Vec::new();
    for tab in gui["tabs"].as_array().into_iter().flatten() {
        if tab["endpoint_id"].is_null() || tab["endpoint_id"]["kind"]=="local" {
            if let Some(path)=tab["cwd"].as_str() { paths.push(path.to_owned()) }
        }
    }
    for path in legacy["cwd_history"]["local"].as_array().into_iter().flatten().filter_map(Value::as_str) { paths.push(path.into()) }
    if let Some(path)=legacy["session_cwd"].as_str() { paths.push(path.into()) }
    let mut unique=HashSet::new();
    for path in paths {
        if path.replace('\\',"/").ends_with("/deepseek-harness/default-workspace") { continue }
        if let Ok(path)=canonical(&path) { if unique.insert(path.clone()) { insert(&mut value,path,None)?; } }
    }
    hub.store.save_document("workspaces",0,value)
}
pub(super) fn validate(value: &Value) -> Result<()> {
    if value["version"]!=2 || value.pointer("/global/initialized")!=Some(&Value::Bool(true)) || !value["tables"]["workspaces"].is_object() || !value["global"]["workspaceIds"].is_array() { bail!("invalid Kode workspace catalog") }
    if value["tables"]["workspaces"].as_object().unwrap().len()>4096 { bail!("workspace catalog is too large") }
    for (id,row) in value["tables"]["workspaces"].as_object().unwrap() {
        if !super::model::valid_id(id) { bail!("invalid workspace identity") }
        let path=row["path"].as_str().ok_or_else(||anyhow::anyhow!("workspace path missing"))?;
        if !Path::new(path).is_absolute() || path.len()>4096 { bail!("workspace path must be absolute") }
        title(row["title"].as_str().unwrap_or(""))?;
        if !row["sessionIds"].is_array() { bail!("workspace membership missing") }
    }
    Ok(())
}
fn catalog_rows(doc: &Value) -> Vec<Value> {
    if let Some(ids) = doc["global"]["workspaceIds"].as_array() {
        ids.iter().filter_map(|id| {
            let id = id.as_str()?;
            let mut row = doc["tables"]["workspaces"][id].as_object()?.clone();
            row.insert("id".into(), json!(id));
            Some(Value::Object(row))
        }).collect()
    } else {
        doc["workspaces"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|w| {
                let path = w["path"].as_str()?.trim();
                if path.is_empty() {
                    return None;
                }
                Some(json!({
                    "id": w["id"].as_str().unwrap_or(path),
                    "title": w["title"].as_str().or_else(|| w["name"].as_str()).unwrap_or(path),
                    "path": path,
                }))
            })
            .collect()
    }
}

fn sort_live_catalog(rows: &mut Vec<Value>, root: &Path) {
    rows.retain(|row| row["path"].as_str().is_some_and(|path| Path::new(path).is_dir()));
    let default_root = super::worktrees::effective_root_dir(&super::integrations::Settings::default());
    let roots = [root, default_root.as_path()].map(|path| {
        super::worktrees::normalize_worktree_key(&path.to_string_lossy())
    });
    let home = dirs::home_dir();
    let ordinary = |row: &Value| {
        let path = Path::new(row["path"].as_str().unwrap_or_default());
        !super::pa_home::internal_path(path) && !roots.iter().any(|root| path.starts_with(root)) && home.as_ref().is_none_or(|home| {
            path != home && !path.starts_with(home.join(".kode/plugins/bots"))
        })
    };
    rows.sort_by_cached_key(|row| {
        let title = row["title"].as_str().or_else(|| row["path"].as_str()).unwrap_or_default().to_lowercase();
        let chunks = title.split_inclusive(|c: char| !c.is_ascii_digit()).map(|chunk| {
            let digits = chunk.trim_end_matches(|c: char| !c.is_ascii_digit());
            if digits.is_empty() {
                (chunk.chars().next().unwrap_or_default(), 0, String::new(), String::new())
            } else {
                let number = digits.trim_start_matches('0');
                ('0', number.len(), number.to_owned(), chunk[digits.len()..].to_owned())
            }
        }).collect::<Vec<_>>();
        (!ordinary(row), chunks, row["path"].as_str().unwrap_or_default().to_owned())
    });
}

fn configured_worktree_root(hub: &Hub) -> std::path::PathBuf {
    super::worktrees::effective_root_dir(&super::integrations::settings(hub).unwrap_or_default())
}

pub(super) fn read_catalog(hub: &Hub) -> Result<Vec<Value>> {
    let root = configured_worktree_root(hub);
    let _gate = hub.gate.lock();
    let stored = hub.store.document("workspaces")?;
    let mut value = stored["value"].clone();
    if remove_missing_worktrees(&mut value, &root, &[]) {
        hub.store.save_document("workspaces", stored["revision"].as_u64().unwrap(), value.clone())?;
    }
    prune_parents(hub, &value)?;
    let mut rows = catalog_rows(&value);
    sort_live_catalog(&mut rows, &root);
    Ok(rows)
}

pub(super) fn local(hub: &Hub, command: Command) -> Result<Value> {
    if let Command::SessionCatalog { offset } = command { return super::session_catalog::local(hub,offset) }
    if let Command::RestoreSession { session_id } = command {
        anyhow::ensure!(super::model::valid_id(&session_id), "invalid session identity");
        let restored = super::session_lifecycle::restore_session(hub, &session_id, true)?;
        return Ok(json!({"restored": restored}));
    }
    if let Command::ArchiveProjection = command {
        let archives = hub.reconcile_archive_visibility()?;
        let mut ids: Vec<_> = archives.ids.iter().collect();
        ids.sort_unstable();
        return Ok(json!({"archived_session_ids": ids}));
    }
    if let Command::ResolveSessionAliases { session_id } = command {
        anyhow::ensure!(super::model::valid_id(&session_id), "invalid session identity");
        let aliases = super::session_lifecycle::expand_ids(hub, &[session_id]);
        return Ok(json!({"aliases": aliases}));
    }
    let root = matches!(command, Command::List).then(|| configured_worktree_root(hub));
    let _gate=hub.gate.lock();
    let stored=ensure(hub)?; let mut value=stored["value"].clone();
    simplify_paths(&mut value);
    let id=match command {
        Command::SessionCatalog { .. } | Command::RestoreSession { .. } | Command::ArchiveProjection | Command::ResolveSessionAliases { .. } => unreachable!(),
        Command::AgentConfiguration | Command::DelegationConfiguration { .. } => bail!("Agent configuration requires an authenticated execution node"),
        Command::SessionImage { .. } => bail!("session images require an authenticated peer"),
        Command::ArchiveSession { .. } => bail!("session archive requires an authenticated execution controller"),
        Command::List => {
            remove_missing_worktrees(&mut value, root.as_deref().unwrap(), &[]);
            None
        },
        Command::Create{path,title}=>Some(insert(&mut value,canonical(&path)?,title)?),
        Command::Rename{id,title:name}=>{ if value["tables"]["workspaces"].get(&id).is_none(){bail!("workspace not found on this node")};value["tables"]["workspaces"][&id]["title"]=json!(title(&name)?); value["tables"]["workspaces"][&id]["updatedAt"]=json!(stamp());Some(id) },
        Command::Delete{id}=>{value["tables"]["workspaces"].as_object_mut().unwrap().remove(&id);value["global"]["workspaceIds"].as_array_mut().unwrap().retain(|row|row.as_str()!=Some(&id));Some(id)},
    };
    let stored=if value!=stored["value"] { validate(&value)?; hub.store.save_document("workspaces",stored["revision"].as_u64().unwrap(),value.clone())? } else {stored};
    prune_parents(hub, &value)?;
    let mut items = catalog_rows(&value);
    if let Some(root) = root { sort_live_catalog(&mut items, &root); }
    Ok(json!({"node_id":hub.node_id(),"revision":stored["revision"],"workspaces":items,"workspace_id":id}))
}
pub(super) struct Registration<'a> {
    pub title: Option<&'a str>,
}

/// Prepare a catalog update while the caller holds the workbench mutation gate.
pub(super) fn prepare_registration(hub: &Hub, paths: &[String], name: Option<&str>) -> Result<Option<(u64, Value)>> {
    if paths.is_empty() { return Ok(None) }
    let stored = ensure(hub)?;
    let mut value = stored["value"].clone();
    simplify_paths(&mut value);
    for path in paths {
        insert(&mut value, canonical(path)?, name.map(str::to_owned))?;
    }
    if value == stored["value"] { return Ok(None) }
    validate(&value)?;
    Ok(Some((stored["revision"].as_u64().unwrap(), value)))
}

pub(super) fn unregister_missing_worktrees(hub: &Hub, root: &Path, removed: &[String]) -> Result<()> {
    let _gate = hub.gate.lock();
    let stored = hub.store.document("workspaces")?;
    let mut value = stored["value"].clone();
    if remove_missing_worktrees(&mut value, root, removed) {
        hub.store.save_document("workspaces", stored["revision"].as_u64().unwrap(), value.clone())?;
    }
    prune_parents(hub, &value)
}

fn prune_parents(hub: &Hub, value: &Value) -> Result<()> {
    let Some(rows) = value["tables"]["workspaces"].as_object() else { return Ok(()) };
    let index = hub.store.document("session-index")?;
    let mut data = index["value"].clone();
    let Some(parents) = data.get_mut("worktreeParents").and_then(Value::as_object_mut) else { return Ok(()) };
    let before = parents.len();
    parents.retain(|id, parent| rows.contains_key(id) && parent.as_str().is_some_and(|p| rows.contains_key(p)));
    if parents.len() != before {
        hub.store.save_document("session-index", index["revision"].as_u64().unwrap(), data)?;
    }
    Ok(())
}

fn remove_missing_worktrees(value: &mut Value, root: &Path, removed: &[String]) -> bool {
    let default_root = super::worktrees::effective_root_dir(&super::integrations::Settings::default());
    let roots = [root, default_root.as_path()].into_iter().filter(|root| root.is_absolute())
        .map(|root| super::worktrees::normalize_worktree_key(&root.to_string_lossy())).collect::<Vec<_>>();
    let Some(rows) = value["tables"]["workspaces"].as_object_mut() else { return false };
    let mut deleted = HashSet::new();
    rows.retain(|id, row| {
        let Some(path) = row["path"].as_str() else { return true };
        let key = super::worktrees::normalize_worktree_key(path);
        let managed = removed.contains(&key) || roots.iter().any(|root| {
            key != *root && Path::new(&key).starts_with(root)
        });
        if managed && match std::fs::symlink_metadata(path) {
            Ok(_) => super::worktrees::linked_root(Path::new(path)).is_none(),
            Err(error) => error.kind() == std::io::ErrorKind::NotFound,
        } {
            deleted.insert(id.clone());
            false
        } else {
            true
        }
    });
    if !deleted.is_empty() {
        if let Some(ids) = value["global"]["workspaceIds"].as_array_mut() {
            ids.retain(|id| id.as_str().is_none_or(|id| !deleted.contains(id)));
        }
        if value["global"]["defaultWorkspaceId"].as_str().is_some_and(|id| deleted.contains(id)) {
            value["global"].as_object_mut().unwrap().remove("defaultWorkspaceId");
        }
    }
    !deleted.is_empty()
}

pub(super) async fn execute(hub: Arc<Hub>, command: Command) -> Result<Value> { tokio::task::spawn_blocking(move || local(&hub,command)).await? }

#[cfg(all(test, windows))]
mod windows_tests {
    use super::*;
    #[test]
    fn workspace_paths_never_keep_the_verbatim_prefix() {
        let dir=tempfile::tempdir().unwrap();
        let path=canonical(dir.path().to_str().unwrap()).unwrap();
        assert!(!path.starts_with(r"\\?\"), "{path}");
        // Rows registered by older builds are rewritten and deduplicated against new registrations.
        let mut value=initial();
        let legacy=std::fs::canonicalize(dir.path()).unwrap().to_string_lossy().into_owned();
        let id=insert(&mut value,legacy,None).unwrap();
        simplify_paths(&mut value);
        assert_eq!(value["tables"]["workspaces"][&id]["path"],json!(path));
        assert_eq!(insert(&mut value,path,None).unwrap(),id);
    }
}

#[test]
fn pa_home_sorts_after_ordinary_projects() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path().join(".kode/pa");
    let project = tmp.path().join("project");
    std::fs::create_dir_all(&home).unwrap();
    std::fs::create_dir_all(&project).unwrap();
    let mut rows = vec![json!({"path":home,"title":"A"}), json!({"path":project,"title":"Z"})];
    sort_live_catalog(&mut rows, Path::new("/worktrees"));
    assert_eq!(rows[0]["path"], json!(project));
}
