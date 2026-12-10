//! The unified host record: one row per remote node, keyed by `node_id`.
//!
//! GUI endpoints, the DSH `ssh-hosts` document and hub peers used to be three
//! separate truths. They are merged once, here, and marked done in the same
//! file; after migration the runtime never reads or writes the legacy docs.
use crate::{messaging::Peer, remote_hosts::ssh::SshTarget};
use anyhow::{Context as _, Result};
use parking_lot::{Mutex, MutexGuard};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    io::Write,
    path::{Path, PathBuf},
    time::SystemTime,
};

pub const HOSTS_PATH_ENV: &str = "KODE_UNIFIED_HOSTS_PATH";
pub const SSH_HOSTS_DOCUMENT: &str = "ssh-hosts";
pub const SESSION_INDEX_DOCUMENT: &str = "session-index";
/// Version 1 could mark `dsh_ssh_hosts` done from a process whose store had no
/// `ssh-hosts` document, so version 2 re-runs that (idempotent) merge once.
pub const MIGRATION_VERSION: u32 = 2;

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct MigrationState {
    #[serde(default)]
    pub gui_endpoints: bool,
    #[serde(default)]
    pub dsh_ssh_hosts: bool,
    #[serde(default)]
    pub version: u32,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct HostServices {
    /// DSH web view: only the browser's ticket flow may use `token`.
    #[serde(default)]
    pub dsh_web: Option<DshWebService>,
    /// GUI attachment directory on the remote host.
    #[serde(default)]
    pub attachment_dir: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct DshWebService {
    pub remote_port: u16,
    pub token: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct HostRecord {
    pub node_id: String,
    pub display_name: String,
    pub ssh: SshTarget,
    /// Workbench server port on the remote host (peer/ssh tunnel target).
    #[serde(default)]
    pub remote_port: Option<u16>,
    /// Direct HTTP endpoint (non-SSH legacy deployments).
    #[serde(default)]
    pub direct_url: Option<String>,
    #[serde(default)]
    pub aliases: Vec<String>,
    #[serde(default)]
    pub services: HostServices,
    /// Only kept for the 401 legacy-endpoint fallback; never returned by the API.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub legacy_admin_token: Option<String>,
}

impl HostRecord {
    pub fn new(node_id: impl Into<String>, ssh: SshTarget) -> Self {
        let node_id = node_id.into();
        Self {
            display_name: node_id.clone(),
            node_id,
            ssh,
            remote_port: None,
            direct_url: None,
            aliases: Vec::new(),
            services: HostServices::default(),
            legacy_admin_token: None,
        }
    }

    /// API view: the fallback credential is never handed to a frontend.
    pub fn public_view(&self) -> Self {
        let mut view = self.clone();
        view.legacy_admin_token = None;
        view
    }

    pub fn matches(&self, id: &str) -> bool {
        self.node_id == id || self.aliases.iter().any(|a| a == id)
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct HostsDocument {
    #[serde(default)]
    pub hosts: Vec<HostRecord>,
    #[serde(default)]
    pub migration: MigrationState,
}

/// One-shot migration inputs, read once from the legacy documents and peers.
#[derive(Clone, Default)]
pub struct MigrationInput {
    pub gui_endpoints: Vec<LegacyEndpoint>,
    pub dsh_ssh_hosts: Vec<LegacySshHost>,
    pub peers: Vec<Peer>,
    /// Only mark a source migrated when its legacy document was readable.
    pub gui_endpoints_ready: bool,
    pub dsh_ssh_hosts_ready: bool,
}

#[derive(Clone, Debug, Default, Deserialize)]
pub struct LegacyEndpoint {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub node_id: String,
    #[serde(default)]
    pub display_name: String,
    #[serde(default)]
    pub ssh_host: String,
    #[serde(default)]
    pub ssh_port: u16,
    #[serde(default)]
    pub ssh_remote_port: u16,
    #[serde(default)]
    pub token: String,
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub ssh_attachment_dir: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
pub struct LegacySshHost {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub host: String,
    #[serde(default)]
    pub port: u16,
    #[serde(default)]
    pub remote_port: u16,
    #[serde(default)]
    pub token: String,
    #[serde(default)]
    pub config_file: Option<PathBuf>,
    #[serde(default)]
    pub node_id: String,
}

pub fn default_hosts_path() -> PathBuf {
    if let Some(raw) = std::env::var_os(HOSTS_PATH_ENV) {
        if !raw.is_empty() {
            return PathBuf::from(raw);
        }
    }
    dirs::home_dir()
        .unwrap_or_default()
        .join(".config/kode/unified-hosts.json")
}

/// Serializable, 0600 and atomic (temp file + rename) host registry.
///
/// The desktop runs more than one bridge router against the same file, so the
/// cached document is reloaded whenever the file changed on disk; otherwise a
/// process would overwrite another's writes with its stale copy.
pub struct HostStore {
    path: PathBuf,
    doc: Mutex<HostsDocument>,
    stamp: Mutex<Option<(SystemTime, u64)>>,
}

impl Default for HostStore {
    fn default() -> Self {
        let path = default_hosts_path();
        let doc = load(&path).unwrap_or_default();
        Self::with(path, doc)
    }
}

fn file_stamp(path: &Path) -> Option<(SystemTime, u64)> {
    let meta = std::fs::metadata(path).ok()?;
    Some((meta.modified().ok()?, meta.len()))
}

fn upgrade(mut doc: HostsDocument) -> HostsDocument {
    if doc.migration.version < MIGRATION_VERSION {
        doc.migration.dsh_ssh_hosts = false;
        doc.migration.version = MIGRATION_VERSION;
    }
    doc
}

fn load(path: &Path) -> Result<HostsDocument> {
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(HostsDocument::default()),
        Err(e) => return Err(e.into()),
    };
    serde_json::from_slice(&bytes).with_context(|| format!("invalid host registry: {}", path.display()))
}

impl HostStore {
    pub fn open(path: PathBuf) -> Result<Self> {
        let doc = load(&path)?;
        Ok(Self::with(path, doc))
    }

    fn with(path: PathBuf, doc: HostsDocument) -> Self {
        Self {
            stamp: Mutex::new(file_stamp(&path)),
            doc: Mutex::new(upgrade(doc)),
            path,
        }
    }

    /// The cached document, reloaded first if another process rewrote the file.
    fn current(&self) -> MutexGuard<'_, HostsDocument> {
        let mut doc = self.doc.lock();
        let stamp = file_stamp(&self.path);
        let mut seen = self.stamp.lock();
        if stamp != *seen {
            if let Ok(fresh) = load(&self.path) {
                *doc = upgrade(fresh);
            }
            *seen = stamp;
        }
        doc
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    fn persist(&self, doc: &HostsDocument) -> Result<()> {
        let dir = self.path.parent().unwrap_or_else(|| Path::new("."));
        std::fs::create_dir_all(dir)?;
        let bytes = serde_json::to_vec_pretty(doc)?;
        let mut tmp = tempfile::Builder::new()
            .prefix("unified-hosts-")
            .suffix(".tmp")
            .tempfile_in(dir)?;
        tmp.write_all(&bytes)?;
        tmp.as_file_mut().sync_all()?;
        tmp.persist(&self.path)
            .with_context(|| format!("publish host registry: {}", self.path.display()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&self.path, std::fs::Permissions::from_mode(0o600))?;
        }
        Ok(())
    }

    fn write(&self, doc: &HostsDocument) -> Result<()> {
        self.persist(doc)?;
        *self.stamp.lock() = file_stamp(&self.path);
        Ok(())
    }

    pub fn list(&self) -> Vec<HostRecord> {
        self.current().hosts.clone()
    }

    pub fn document(&self) -> HostsDocument {
        self.current().clone()
    }

    pub fn get(&self, id_or_alias: &str) -> Option<HostRecord> {
        self.current()
            .hosts
            .iter()
            .find(|h| h.matches(id_or_alias))
            .cloned()
    }

    pub fn upsert(&self, record: HostRecord) -> Result<()> {
        if !record.ssh.host.is_empty() {
            record.ssh.validate()?;
        }
        let mut doc = self.current();
        if let Some(existing) = doc.hosts.iter_mut().find(|h| h.node_id == record.node_id) {
            *existing = record;
        } else {
            doc.hosts.push(record);
        }
        self.write(&doc)
    }

    pub fn patch_services(&self, node_id: &str, services: HostServices) -> Result<Option<HostRecord>> {
        let mut doc = self.current();
        let Some(host) = doc.hosts.iter_mut().find(|h| h.node_id == node_id) else {
            return Ok(None);
        };
        host.services = services;
        let view = host.public_view();
        self.write(&doc)?;
        Ok(Some(view))
    }

    pub fn remove(&self, node_id: &str) -> Result<Option<HostRecord>> {
        let mut doc = self.current();
        let Some(index) = doc.hosts.iter().position(|h| h.node_id == node_id) else {
            return Ok(None);
        };
        let removed = doc.hosts.remove(index);
        self.write(&doc)?;
        Ok(Some(removed))
    }

    /// Merge the three legacy truths once. Repeat calls are no-ops, and peers
    /// stay the live source for link tokens (they are never stored here).
    pub fn migrate(&self, input: &MigrationInput) -> Result<()> {
        let mut doc = self.current();
        let mut changed = false;
        if !doc.migration.gui_endpoints && input.gui_endpoints_ready {
            for endpoint in &input.gui_endpoints {
                merge_endpoint(&mut doc, endpoint, &input.peers);
            }
            doc.migration.gui_endpoints = true;
            changed = true;
        }
        if !doc.migration.dsh_ssh_hosts && input.dsh_ssh_hosts_ready {
            for host in &input.dsh_ssh_hosts {
                merge_dsh_host(&mut doc, host, &input.peers);
            }
            doc.migration.dsh_ssh_hosts = true;
            changed = true;
        }
        changed |= merge_peers(&mut doc, &input.peers);
        if changed {
            self.write(&doc)?;
        }
        Ok(())
    }

    /// Peers registered after migration (e.g. by a deploy job) also need a row.
    pub fn sync_peers(&self, peers: &[Peer]) -> Result<()> {
        let mut doc = self.current();
        if merge_peers(&mut doc, peers) {
            self.write(&doc)?;
        }
        Ok(())
    }
}

pub fn add_alias(host: &mut HostRecord, alias: &str) {
    if alias.is_empty() || alias == host.node_id || host.aliases.iter().any(|a| a == alias) {
        return;
    }
    host.aliases.push(alias.to_string());
}

pub fn stable_id(ssh: &SshTarget) -> String {
    let mut digest = Sha256::new();
    digest.update(format!("{}:{}", ssh.host, ssh.port).as_bytes());
    format!("ssh-{:x}", digest.finalize())[..20].to_string()
}

fn ssh_target(host: &str, port: u16, config_file: Option<PathBuf>) -> SshTarget {
    SshTarget {
        host: host.to_string(),
        port: if port == 0 { 22 } else { port },
        config_file,
        use_config_port: false,
    }
}

fn peer_for<'a>(peers: &'a [Peer], ssh: &SshTarget) -> Option<&'a Peer> {
    peers.iter().find(|p| {
        p.ssh.as_ref().is_some_and(|s| {
            s.host.eq_ignore_ascii_case(&ssh.host) && s.port == ssh.port
        })
    })
}

/// Resolve one legacy row to the canonical node id: peer first, then an
/// existing record by alias or (host,port), then a stable derived id.
fn resolve<'a>(
    doc: &'a mut HostsDocument,
    ssh: &SshTarget,
    aliases: &[&str],
    peers: &[Peer],
) -> &'a mut HostRecord {
    let peer_id = peer_for(peers, ssh).map(|p| p.node_id.clone());
    let index = doc
        .hosts
        .iter()
        .position(|h| {
            h.node_id == peer_id.clone().unwrap_or_default()
                || aliases.iter().any(|a| h.matches(a))
                || (h.ssh.host.eq_ignore_ascii_case(&ssh.host) && h.ssh.port == ssh.port)
        })
        .unwrap_or_else(|| {
            let node_id = peer_id.unwrap_or_else(|| stable_id(ssh));
            doc.hosts.push(HostRecord::new(node_id, ssh.clone()));
            doc.hosts.len() - 1
        });
    let mut host = &mut doc.hosts[index];
    // Peer SSH config is authoritative for the connection policy.
    if host.ssh.host.is_empty() {
        host.ssh = ssh.clone();
    }
    for alias in aliases {
        add_alias(&mut host, alias);
    }
    host
}

fn merge_endpoint(doc: &mut HostsDocument, e: &LegacyEndpoint, peers: &[Peer]) {
    if e.ssh_host.is_empty() && e.base_url.is_empty() {
        return;
    }
    let aliases: Vec<&str> = [e.id.as_str(), e.node_id.as_str()]
        .into_iter()
        .filter(|a| !a.is_empty())
        .collect();
    if e.ssh_host.is_empty() {
        merge_direct_endpoint(doc, e, &aliases);
        return;
    }
    let ssh = ssh_target(&e.ssh_host, e.ssh_port, None);
    let host = resolve(doc, &ssh, &aliases, peers);
    if host.display_name.is_empty()
        || host.display_name == host.node_id
            && !e.display_name.is_empty()
    {
        host.display_name = if e.display_name.is_empty() {
            host.node_id.clone()
        } else {
            e.display_name.clone()
        };
    }
    if e.ssh_remote_port != 0 {
        host.remote_port = Some(e.ssh_remote_port);
    }
    if let Some(dir) = &e.ssh_attachment_dir {
        host.services.attachment_dir = Some(dir.clone());
    }
    if !e.token.is_empty() {
        host.legacy_admin_token = Some(e.token.clone());
    }
}


fn merge_direct_endpoint(doc: &mut HostsDocument, e: &LegacyEndpoint, aliases: &[&str]) {
    let index = doc
        .hosts
        .iter()
        .position(|h| aliases.iter().any(|a| h.matches(a)))
        .unwrap_or_else(|| {
            doc.hosts.push(HostRecord::new(
                if e.node_id.is_empty() { &e.id } else { &e.node_id },
                ssh_target("", 22, None),
            ));
            doc.hosts.len() - 1
        });
    let host = &mut doc.hosts[index];
    for alias in aliases {
        add_alias(host, alias);
    }
    if !e.base_url.is_empty() {
        host.direct_url = Some(e.base_url.clone());
    }
    if !e.display_name.is_empty() && host.display_name == host.node_id {
        host.display_name = e.display_name.clone();
    }
    if !e.token.is_empty() {
        host.legacy_admin_token = Some(e.token.clone());
    }
    if let Some(dir) = &e.ssh_attachment_dir {
        host.services.attachment_dir = Some(dir.clone());
    }
}

fn merge_dsh_host(doc: &mut HostsDocument, h: &LegacySshHost, peers: &[Peer]) {
    if h.host.is_empty() {
        return;
    }
    let ssh = ssh_target(&h.host, h.port, h.config_file.clone());
    let aliases: Vec<&str> = [h.id.as_str(), h.node_id.as_str(), h.name.as_str()]
        .into_iter()
        .filter(|a| !a.is_empty())
        .collect();
    let host = resolve(doc, &ssh, &aliases, peers);
    // An explicit DSH display name is the most descriptive legacy label.
    if !h.name.is_empty() {
        host.display_name = h.name.clone();
    }
    if h.remote_port != 0 && !h.token.is_empty() {
        host.services.dsh_web = Some(DshWebService {
            remote_port: h.remote_port,
            token: h.token.clone(),
        });
    }
}

fn merge_peers(doc: &mut HostsDocument, peers: &[Peer]) -> bool {
    let mut changed = false;
    for peer in peers {
        let Some(ssh) = &peer.ssh else { continue };
        let target = ssh_target(&ssh.host, ssh.port, ssh.config_file.clone());
        if doc.hosts.iter().any(|h| h.node_id == peer.node_id) {
            continue;
        }
        let index = doc.hosts.iter().position(|h| {
            h.ssh.host.eq_ignore_ascii_case(&target.host) && h.ssh.port == target.port
        });
        if let Some(index) = index {
            let old_id = doc.hosts[index].node_id.clone();
            let host = &mut doc.hosts[index];
            add_alias(host, &old_id);
            host.node_id = peer.node_id.clone();
        } else {
            let mut host = HostRecord::new(&peer.node_id, target);
            host.remote_port = Some(ssh.remote_port);
            doc.hosts.push(host);
        }
        changed = true;
    }
    changed
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::messaging::SshConfig;
    use serde_json::json;

    fn peer(node_id: &str, host: &str, port: u16) -> Peer {
        Peer {
            node_id: node_id.into(),
            link_token: "x".repeat(40),
            url: None,
            ssh: Some(SshConfig {
                host: host.into(),
                port,
                remote_port: 46767,
                config_file: None,
            }),
        }
    }

    fn marx_cvm_input() -> MigrationInput {
        MigrationInput {
            gui_endpoints: vec![serde_json::from_value(json!({
                "id": "deployed-marxwang-marxwang-any4-devcloud-woa-com",
                "display_name": "remote",
                "ssh_host": "marx-cvm.example",
                "ssh_port": 2222,
                "ssh_remote_port": 9870,
                "token": "legacy-admin-token",
                "ssh_attachment_dir": "/home/example/.kode/attachments"
            }))
            .unwrap()],
            dsh_ssh_hosts: vec![serde_json::from_value(json!({
                "id": "marx-cvm",
                "name": "marx-cvm",
                "host": "marx-cvm.example",
                "port": 2222,
                "remote_port": 33995,
                "token": "dsh-web-token"
            }))
            .unwrap()],
            peers: vec![peer("ssh-ab1637c3e36b4d0aa10781aec14dd9ec", "marx-cvm.example", 2222)],
            gui_endpoints_ready: true,
            dsh_ssh_hosts_ready: true,
        }
    }

    fn store() -> (tempfile::TempDir, HostStore) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("unified-hosts.json");
        (dir, HostStore::open(path).unwrap())
    }

    #[test]
    fn three_legacy_rows_merge_into_one_record_with_all_aliases() {
        let (_dir, store) = store();
        store.migrate(&marx_cvm_input()).unwrap();
        let doc = store.document();
        assert!(doc.migration.gui_endpoints && doc.migration.dsh_ssh_hosts);
        assert_eq!(doc.hosts.len(), 1);
        let host = &doc.hosts[0];
        assert_eq!(host.node_id, "ssh-ab1637c3e36b4d0aa10781aec14dd9ec");
        assert_eq!(host.display_name, "marx-cvm");
        assert_eq!(host.ssh.host, "marx-cvm.example");
        assert_eq!(host.ssh.port, 2222);
        // The peer id is the primary key; the two frontend ids become aliases.
        assert_eq!(host.aliases.len(), 2);
        for alias in [
            "deployed-marxwang-marxwang-any4-devcloud-woa-com",
            "marx-cvm",
            "ssh-ab1637c3e36b4d0aa10781aec14dd9ec",
        ] {
            assert!(store.get(alias).is_some(), "alias {alias} must resolve");
        }
        assert_eq!(host.services.dsh_web.as_ref().unwrap().remote_port, 33995);
        assert_eq!(host.services.dsh_web.as_ref().unwrap().token, "dsh-web-token");
        assert_eq!(
            host.services.attachment_dir.as_deref(),
            Some("/home/example/.kode/attachments")
        );
        assert_eq!(host.legacy_admin_token.as_deref(), Some("legacy-admin-token"));
        assert!(host.public_view().legacy_admin_token.is_none());
        assert!(!serde_json::to_value(&host.public_view()).unwrap().to_string().contains("legacy-admin-token"));
    }

    #[test]
    fn migration_is_idempotent_and_marks_completion() {
        let (_dir, store) = store();
        store.migrate(&marx_cvm_input()).unwrap();
        let before = serde_json::to_value(store.document()).unwrap();
        let mut different = marx_cvm_input();
        different.gui_endpoints[0].display_name = "changed later".into();
        different.dsh_ssh_hosts[0].name = "changed later".into();
        store.migrate(&different).unwrap();
        assert_eq!(before, serde_json::to_value(store.document()).unwrap());
        assert_eq!(store.list().len(), 1);
    }

    #[test]
    fn version_one_registry_reruns_the_dsh_merge_once() {
        let (dir, store) = store();
        let mut first = marx_cvm_input();
        first.dsh_ssh_hosts.clear();
        store.migrate(&first).unwrap();
        // Simulate a registry written by version 1: dsh marked done, no version.
        let path = dir.path().join("unified-hosts.json");
        let mut raw: serde_json::Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        raw["migration"] = json!({"gui_endpoints": true, "dsh_ssh_hosts": true});
        std::fs::write(&path, serde_json::to_vec(&raw).unwrap()).unwrap();

        let reopened = HostStore::open(path).unwrap();
        let doc = reopened.document();
        assert!(!doc.migration.dsh_ssh_hosts);
        assert_eq!(doc.migration.version, MIGRATION_VERSION);
        reopened.migrate(&marx_cvm_input()).unwrap();
        let host = &reopened.list()[0];
        assert_eq!(host.display_name, "marx-cvm");
        assert_eq!(host.services.dsh_web.as_ref().unwrap().remote_port, 33995);
        assert!(reopened.get("marx-cvm").is_some());
        assert!(reopened.document().migration.dsh_ssh_hosts);
    }

    #[test]
    fn stores_sharing_a_file_do_not_overwrite_each_other() {
        let (dir, a) = store();
        let b = HostStore::open(dir.path().join("unified-hosts.json")).unwrap();
        a.upsert(HostRecord::new("ssh-a", ssh_target("a.example", 22, None))).unwrap();
        // `b` loaded before the write; its next mutation must keep `ssh-a`.
        b.upsert(HostRecord::new("ssh-b", ssh_target("b.example", 22, None))).unwrap();
        let ids: Vec<String> = a.list().into_iter().map(|h| h.node_id).collect();
        assert_eq!(ids, ["ssh-a", "ssh-b"]);
    }

    #[test]
    fn registry_file_is_private_and_atomic() {
        let (dir, store) = store();
        store
            .upsert(HostRecord::new("ssh-1", ssh_target("dev.example", 22, None)))
            .unwrap();
        let path = store.path().to_path_buf();
        assert!(path.exists());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().filter_map(|e| e.ok()).filter(|e| e.file_name().to_string_lossy().ends_with(".tmp")).count(), 0);
        assert_eq!(HostStore::open(path).unwrap().list().len(), 1);
    }

    #[test]
    fn sync_peers_reuses_the_existing_row() {
        let (_dir, store) = store();
        store.migrate(&marx_cvm_input()).unwrap();
        store
            .sync_peers(&[peer("ssh-new-peer", "other.example", 22)])
            .unwrap();
        assert_eq!(store.list().len(), 2);
        assert!(store.get("ssh-new-peer").is_some());
        store.sync_peers(&[]).unwrap();
        assert_eq!(store.list().len(), 2);
    }

    #[test]
    fn remove_deletes_the_record_and_aliases() {
        let (_dir, store) = store();
        store.migrate(&marx_cvm_input()).unwrap();
        let removed = store
            .remove("ssh-ab1637c3e36b4d0aa10781aec14dd9ec")
            .unwrap()
            .unwrap();
        assert_eq!(removed.aliases.len(), 2);
        assert!(store.list().is_empty());
        assert!(store.get("marx-cvm").is_none());
        assert!(store.remove("ssh-ab1637c3e36b4d0aa10781aec14dd9ec").unwrap().is_none());
    }
}
