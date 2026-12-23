//! GUI-independent native session discovery. Peers exchange only resumable metadata,
//! never Agent configuration, credentials, or another peer's registrations.
use super::{workspaces::Command, Hub, Peer};
use anyhow::{bail, Result};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::{HashMap, HashSet}, sync::Arc};

fn key(row: &Value) -> String {
    let endpoint=if is_local(row){Value::Null}else{row["endpoint_id"]["id"].clone()};
    json!([endpoint,row["backend_key"],row["session_id"]]).to_string()
}
fn is_local(row: &Value) -> bool {
    row["endpoint_id"].is_null() || row["endpoint_id"]["kind"] == "local"
}
fn sanitized(row: &Value) -> Option<Value> {
    let id = row["session_id"].as_str()?;
    let backend = row["backend_key"].as_str()?;
    let cwd = row["cwd"].as_str()?;
    if !super::model::valid_id(id) || backend.is_empty() || backend.len() > 128
        || cwd.len() > 4096 || !std::path::Path::new(cwd).is_absolute() { return None }
    let mut result = json!({"session_id":id,"backend_key":backend,"cwd":cwd,"transport_kind":"pty","endpoint_id":null,"title":"未命名会话","title_pinned":false});
    if matches!(row["transport_kind"].as_str(), Some("acp" | "runtime")) {
        result["transport_kind"] = row["transport_kind"].clone();
    }
    for field in ["title", "model", "permission_mode", "avatar_id", "dsh_session_id", "workspace_title", "agent_id"] {
        if let Some(value) = row[field].as_str().filter(|value| value.len() <= 512) {
            result[field] = json!(value);
        }
    }
    result["title_pinned"] = json!(row["title_pinned"].as_bool().unwrap_or(false));
    Some(result)
}

pub(super) fn local_all(hub: &Hub) -> Result<Vec<Value>> {
    let _gate = hub.gate.lock();
    let mut stored = hub.store.document("session-index")?;
    let agents = hub.store.document("agents")?;
    let mut bindings = HashMap::new();
    for (id, binding) in agents.pointer("/value/bindings").and_then(Value::as_object).into_iter().flatten() {
        if let Some(thread) = binding["threadId"].as_str().filter(|_| binding["runtime"] != "pty") {
            bindings.entry(thread).or_insert(id);
        }
    }
    // Adopt saved native identities before GUI's next opened-tabs save. A CLI
    // exit or a frontend closing a tab does not delete the saved conversation.
    let mut value = stored["value"].as_object().cloned().unwrap_or_default();
    let mut native = value.get("native_sessions").and_then(Value::as_array).cloned().unwrap_or_default();
    let mut native_keys: HashSet<String> = native.iter().map(key).collect();
    for tab in value.get("gui").and_then(|gui| gui["tabs"].as_array()).into_iter().flatten().filter(|row| is_local(row)) {
        if !native_keys.contains(&key(tab)) {
            if let Some(mut row) = sanitized(tab) {
                native_keys.insert(key(&row));
                if let Some(id) = row["session_id"].as_str().and_then(|id| bindings.get(id)) {
                    row["dsh_session_id"] = json!(id);
                }
                native.push(row);
            }
        }
    }
    if value.get("native_sessions") != Some(&json!(native)) {
        value.insert("native_sessions".into(),json!(native));
        stored = hub.store.save_document("session-index",stored["revision"].as_u64().unwrap(),Value::Object(value))?;
    }
    let workspaces = super::workspaces::ensure(hub)?;
    let mut projects = HashMap::new();
    for project in workspaces.pointer("/value/tables/workspaces").and_then(Value::as_object).into_iter().flat_map(|rows| rows.values()) {
        if let Some(path) = project["path"].as_str() {
            projects.entry(path).or_insert(&project["title"]);
        }
    }
    let directory: HashMap<_, _> = hub.store.sessions()?.into_iter()
        .filter(|info| !info.title.is_empty())
        .map(|info| (info.address.session_id, info.title)).collect();
    let mut archived = ArchiveLookup::from_projection(&workspaces, &hub.store.document(super::session_lifecycle::DOCUMENT)?);
    let retired: HashSet<String> = hub.ctx.upgrade().map(|ctx| ctx.runtimes.shared_identities())
        .unwrap_or_default().iter()
        .filter(|snapshot| snapshot["dto"]["runtime"] == "dsh" && snapshot["dto"]["status"] == "exited")
        .filter_map(|snapshot| snapshot["dto"]["runtime_session_id"].as_str().map(str::to_owned))
        .collect();
    let mut tabs = Vec::new();
    let mut seen = HashSet::new();
    // Native records take precedence; gui.tabs is an opened-tabs snapshot only.
    for tab in native.iter().chain(stored.pointer("/value/gui/tabs").and_then(Value::as_array).into_iter().flatten()).filter(|row| is_local(row)) {
        let Some(mut row) = sanitized(tab) else { continue };
        if !seen.insert(key(&row)) { continue }
        let dsh_id = row["dsh_session_id"].as_str();
        if archived.contains_tab(&row) { continue }
        if retired_runtime_tab(&row, &retired) { continue }
        if let Some(title) = dsh_id.and_then(|id| directory.get(id)) {
            row["title"] = json!(title);
        }
        row["workspace_title"] = row["cwd"].as_str().and_then(|path| projects.get(path)).map(|title| (*title).clone())
            .unwrap_or_else(|| json!("未分组"));
        tabs.push(row);
    }
    if tabs.len() > 4096 { bail!("invalid session catalog page") }
    Ok(tabs)
}

pub(super) fn local(hub: &Hub, offset: usize) -> Result<Value> {
    let tabs = local_all(hub)?;
    if offset > tabs.len() { bail!("invalid session catalog page") }
    let mut page = Vec::new();
    let mut bytes = 0;
    for row in tabs.iter().skip(offset) {
        let size = serde_json::to_vec(row)?.len();
        if bytes + size > 48 * 1024 { break }
        bytes += size; page.push(row.clone());
    }
    let end = offset + page.len();
    Ok(json!({"node_id":hub.node_id(),"tabs":page,"next_offset":if end<tabs.len(){Some(end)}else{None}}))
}

/// Stable native alias also used by DSH when this CLI thread has never
/// been imported. Keep in sync with saved-session-state.js.
pub(super) fn native_archive_id(backend: &str, session: &str) -> String {
    let digest = format!("{:x}", Sha256::digest(format!("{backend}:{session}").as_bytes()));
    format!("{NATIVE_ARCHIVE_PREFIX}{}", &digest[..32])
}

const NATIVE_ARCHIVE_PREFIX: &str = "session-kode-";

pub(super) struct ArchiveLookup {
    ids: HashSet<String>,
    has_native_aliases: bool,
    native_matches: HashMap<(String, String), bool>,
}

impl ArchiveLookup {
    pub(super) fn new(workspaces: &Value) -> Self {
        Self::from_projection(workspaces, &Value::Null)
    }

    pub(super) fn from_projection(workspaces: &Value, lifecycle: &Value) -> Self {
        let ids = super::session_lifecycle::archive_projection(&workspaces["value"], &lifecycle["value"]);
        let has_native_aliases = ids.iter().any(|id| id.starts_with(NATIVE_ARCHIVE_PREFIX) && id.len() == NATIVE_ARCHIVE_PREFIX.len() + 32);
        Self { ids, has_native_aliases, native_matches: HashMap::new() }
    }

    pub(super) fn contains_id(&self, id: &str) -> bool {
        self.ids.contains(id)
    }

    pub(super) fn contains_tab(&mut self, row: &Value) -> bool {
        if self.ids.is_empty() || !is_local(row) {
            return false;
        }
        let Some(session) = row["session_id"].as_str() else { return false };
        if self.contains_id(session) {
            return true;
        }
        if let Some(id) = row["dsh_session_id"].as_str() {
            return self.contains_id(id);
        }
        let Some(backend) = row["backend_key"].as_str().filter(|_| self.has_native_aliases) else { return false };
        *self.native_matches.entry((backend.into(), session.into()))
            .or_insert_with(|| self.ids.contains(native_archive_id(backend, session).as_str()))
    }
}

fn retired_runtime_tab(row: &Value, retired: &HashSet<String>) -> bool {
    is_local(row) && row["transport_kind"] == "runtime"
        && row["session_id"].as_str().is_some_and(|id| retired.contains(id))
}

fn endpoint_for<'a>(peer: &Peer, endpoints: &'a [Value]) -> Option<&'a Value> {
    let ssh = peer.ssh.as_ref()?;
    let mut matches = endpoints.iter().filter(|endpoint| {
        let Some(host) = endpoint["ssh_host"].as_str() else { return false };
        let same_host = host.rsplit('@').next() == ssh.host.rsplit('@').next();
        let same_user = match (host.rsplit_once('@'),ssh.host.rsplit_once('@')) { (Some((left,_)),Some((right,_))) => left==right, _ => true };
        same_host && same_user && endpoint["ssh_port"].as_u64().unwrap_or(22) == u64::from(ssh.port)
    });
    let first = matches.next()?;
    if matches.next().is_some() { None } else { Some(first) }
}
fn merge_remote(tabs: &mut Vec<Value>, remote: Vec<Value>, endpoint: &Value) {
    for row in remote {
        // A peer may only advertise its own local sessions. Scope comes from the
        // owner's configured SSH endpoint, never a value supplied by the peer.
        if !is_local(&row) { continue }
        let Some(mut row) = sanitized(&row) else { continue };
        row["endpoint_id"] = json!({"kind":"remote","id":endpoint["id"]});
        if let Some(index) = tabs.iter().position(|tab| key(tab) == key(&row)) { tabs[index] = row; }
        else { tabs.push(row); }
    }
}
async fn read_node(hub: &Arc<Hub>, node: &str) -> Result<Vec<Value>> {
    let mut offset = 0;
    let mut tabs = Vec::new();
    loop {
        let page = hub.workspace(node,Command::SessionCatalog { offset }).await?;
        if page["node_id"].as_str() != Some(if hub.is_local_node(Some(node)) { hub.node_id() } else { node }) { bail!("session catalog belongs to another node") }
        tabs.extend(page["tabs"].as_array().ok_or_else(||anyhow::anyhow!("invalid session catalog"))?.clone());
        match page["next_offset"].as_u64() {
            Some(next) if next as usize > offset && next <= 4096 => offset = next as usize,
            None => break,
            _ => bail!("invalid session catalog pagination"),
        }
    }
    Ok(tabs)
}
pub(super) async fn federated(hub: Arc<Hub>) -> Result<Value> {
    let local_hub = hub.clone();
    let mut tabs = tokio::task::spawn_blocking(move || local_all(&local_hub)).await??;
    let index = hub.store.document("session-index")?;
    let endpoints = index.pointer("/value/gui/endpoints").and_then(Value::as_array).cloned().unwrap_or_default();
    // Previously opened remote tabs remain available if a peer is offline.
    for row in index.pointer("/value/gui/tabs").and_then(Value::as_array).into_iter().flatten().filter(|row| !is_local(row)) {
        if endpoints.iter().any(|endpoint| endpoint["id"] == row["endpoint_id"]["id"]) {
            if let Some(mut tab) = sanitized(row) { tab["endpoint_id"] = row["endpoint_id"].clone(); tabs.push(tab); }
        }
    }
    let peers = hub.peers();
    let results = futures_util::future::join_all(peers.iter().filter_map(|peer| endpoint_for(peer,&endpoints).map(|endpoint| (peer,endpoint))).map(|(peer,endpoint)| {
        let hub = &hub;
        async move { (endpoint,tokio::time::timeout(std::time::Duration::from_secs(3),read_node(hub,&peer.node_id)).await) }
    })).await;
    let mut unavailable = Vec::new();
    for (endpoint,result) in results {
        match result { Ok(Ok(remote)) => merge_remote(&mut tabs,remote,endpoint), _ => unavailable.push(endpoint["id"].clone()) }
    }
    Ok(json!({"tabs":tabs,"unavailable_endpoints":unavailable}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn legacy_archive_ids_hide_local_tabs_without_hiding_remote_history() {
        let workspaces = json!({"value":{"global":{"archivedSessionIds":["legacy", "shared"]}}});
        let mut archived = ArchiveLookup::new(&workspaces);
        assert!(archived.contains_tab(&json!({"session_id":"legacy"})));
        assert!(archived.contains_tab(&json!({"session_id":"native","dsh_session_id":"shared"})));
        assert!(!archived.contains_tab(&json!({"session_id":"active"})));
        assert!(!archived.contains_tab(&json!({"session_id":"legacy","endpoint_id":{"kind":"remote","id":"ssh"}})));
        assert!(archived.native_matches.is_empty());
        let saved = json!({"backend_key":"codex","session_id":"terminal"});
        let workspaces = json!({"value":{"global":{"archivedSessionIds":[native_archive_id("codex", "terminal")]}}});
        let mut derived = ArchiveLookup::new(&workspaces);
        assert!(derived.contains_tab(&saved));
        assert!(derived.contains_tab(&saved));
        assert_eq!(derived.native_matches.len(), 1);
        assert!(!derived.contains_tab(&json!({"backend_key":"codex","session_id":"terminal","dsh_session_id":"explicit"})));
        assert!(!derived.contains_tab(&json!({"backend_key":"other","session_id":"terminal"})));
        assert!(!ArchiveLookup::new(&Value::Null).contains_tab(&saved));
        let retired = HashSet::from(["draft".to_owned()]);
        assert!(retired_runtime_tab(&json!({"session_id":"draft","transport_kind":"runtime"}), &retired));
        assert!(!retired_runtime_tab(&json!({"session_id":"draft","transport_kind":"pty"}), &retired));
    }

    #[test]
    fn ssh_endpoint_mapping_accepts_config_user_but_rejects_ambiguous_hosts() {
        let peer=Peer{node_id:"remote".into(),link_token:"private".into(),url:None,ssh:Some(super::super::SshConfig{host:"server.example".into(),port:2200,remote_port:47981,config_file:None})};
        let endpoint=json!({"id":"remote","ssh_host":"developer@server.example","ssh_port":2200});
        assert_eq!(endpoint_for(&peer,&[endpoint.clone()]).unwrap()["id"],"remote");
        assert!(endpoint_for(&peer,&[endpoint.clone(),endpoint]).is_none());
        assert!(endpoint_for(&peer,&[json!({"ssh_host":"server.example","ssh_port":22})]).is_none());
    }
    #[test]
    #[cfg(not(windows))]
    fn remote_rows_are_scoped_deduplicated_and_do_not_export_secrets() {
        let row = json!({"backend_key":"codex","session_id":"native-1","cwd":"/srv/project","title":"Helper","workspace_title":"Project","token":"private","env":{"KEY":"private"}});
        let mut tabs = vec![row.clone()];
        let endpoint = json!({"id":"server.example"});
        merge_remote(&mut tabs,vec![row.clone(),row.clone()],&endpoint);
        assert_eq!(tabs.len(),2);
        assert_eq!(tabs[1]["endpoint_id"],json!({"kind":"remote","id":"server.example"}));
        assert_eq!(tabs[1]["workspace_title"],"Project");
        assert!(tabs[1].get("token").is_none());assert!(tabs[1].get("env").is_none());
        let mut foreign = row; foreign["endpoint_id"] = json!({"kind":"remote","id":"another.example"});
        merge_remote(&mut tabs,vec![foreign],&endpoint);assert_eq!(tabs.len(),2);
    }
}
