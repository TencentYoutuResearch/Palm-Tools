//! One-shot import of the legacy GUI `state.json` endpoints and the DSH
//! `ssh-hosts` workbench document. After `HostsDocument::migration` marks both
//! sources done, neither document is read or written again.
use crate::{host_discovery, messaging::Hub, remote_hosts::records};
use serde_json::Value;
use std::sync::Arc;

fn endpoints_from_value(value: &Value) -> Vec<records::LegacyEndpoint> {
    value["endpoints"]
        .as_array()
        .and_then(|rows| serde_json::from_value::<Vec<records::LegacyEndpoint>>(Value::Array(rows.clone())).ok())
        .unwrap_or_default()
}

/// A stored legacy document. `Store::document` answers a missing key with
/// revision 0, which must not count as "migrated with nothing in it": the
/// desktop runs routers over different stores against the same registry.
fn stored_document(hub: Option<&Arc<Hub>>, key: &str) -> Option<Value> {
    let doc = hub?.store.document(key).ok()?;
    (doc["revision"].as_u64().unwrap_or(0) > 0).then_some(doc)
}

fn read_gui_endpoints(hub: Option<&Arc<Hub>>) -> (bool, Vec<records::LegacyEndpoint>) {
    if let Some(path) = host_discovery::gui_state_path() {
        if let Ok(bytes) = std::fs::read(path) {
            if let Ok(state) = serde_json::from_slice::<Value>(&bytes) {
                return (true, endpoints_from_value(&state));
            }
        }
    }
    if let Some(doc) = stored_document(hub, records::SESSION_INDEX_DOCUMENT) {
        let value = doc
            .pointer("/value/gui")
            .cloned()
            .unwrap_or_else(|| doc["value"]["gui"].clone());
        return (true, endpoints_from_value(&value));
    }
    (false, Vec::new())
}

fn read_dsh_hosts(hub: Option<&Arc<Hub>>) -> (bool, Vec<records::LegacySshHost>) {
    let Some(doc) = stored_document(hub, records::SSH_HOSTS_DOCUMENT) else {
        return (false, Vec::new());
    };
    let hosts = doc["value"]
        .as_array()
        .and_then(|rows| serde_json::from_value::<Vec<records::LegacySshHost>>(Value::Array(rows.clone())).ok())
        .unwrap_or_default();
    (true, hosts)
}

/// Called once when the router is assembled; the store itself enforces the
/// one-shot behaviour and records the migration state in the same file.
pub fn migrate_once(ctx: &Arc<crate::Ctx>) {
    let hub = ctx.node_hub.lock().upgrade();
    let peers = hub.as_ref().map(|h| h.managed_peers()).unwrap_or_default();
    let doc = ctx.hosts.document();
    let (gui_endpoints_ready, gui_endpoints) = if doc.migration.gui_endpoints {
        (false, Vec::new())
    } else {
        read_gui_endpoints(hub.as_ref())
    };
    let (dsh_ssh_hosts_ready, dsh_ssh_hosts) = if doc.migration.dsh_ssh_hosts {
        (false, Vec::new())
    } else {
        read_dsh_hosts(hub.as_ref())
    };
    let input = records::MigrationInput {
        gui_endpoints,
        dsh_ssh_hosts,
        peers,
        gui_endpoints_ready,
        dsh_ssh_hosts_ready,
    };
    if let Err(error) = ctx.hosts.migrate(&input) {
        tracing::warn!(error = %error, "unified host migration failed");
    }
}
