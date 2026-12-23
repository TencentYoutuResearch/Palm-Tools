//! A paired execution node reads the controller's Agent configuration on demand.
//! The execution node still owns its immutable session bindings.
use super::{agents, delegation_roles, integrations, model::valid_id, workspaces::Command, Hub};
use anyhow::{bail, Context, Result};
use serde_json::{json, Value};
use std::sync::Arc;

const KEY: &str = "agent-authority";

pub(super) fn node(hub: &Hub) -> Result<Option<String>> {
    Ok(hub.store.document(KEY)?["value"]["node_id"]
        .as_str()
        .map(str::to_owned))
}

pub(super) fn enroll(hub: &Hub, controller: &str) -> Result<()> {
    let _guard = hub.gate.lock();
    let row = hub.store.document(KEY)?;
    if let Some(current) = row["value"]["node_id"].as_str() {
        if current == controller {
            return Ok(());
        }
        bail!("this execution node already has an Agent configuration owner");
    }
    if !valid_id(controller)
        || !hub
            .peers()
            .iter()
            .any(|peer| peer.node_id == controller && peer.url.is_none() && peer.ssh.is_none())
    {
        bail!("Agent configuration owner must be the paired controlling node");
    }
    let registry = hub.store.document("agents")?;
    let mut value = registry["value"].clone();
    attach_binding_keys(&mut value);
    if value != registry["value"] {
        hub.store
            .save_document("agents", registry["revision"].as_u64().unwrap(), value)?;
    }
    hub.store.save_document(
        KEY,
        row["revision"].as_u64().unwrap_or(0),
        json!({"node_id":controller}),
    )?;
    agents::refresh_launch_catalog(hub)?;
    Ok(())
}

pub(super) fn require_local_owner(hub: &Hub) -> Result<()> {
    if node(hub)?.is_some() {
        bail!("Agent configuration is managed by the controlling Kode backend; edit it there");
    }
    Ok(())
}

fn require_execution_peer(hub: &Hub, peer: &str) -> Result<()> {
    require_local_owner(hub)?;
    if !hub
        .peers()
        .iter()
        .any(|entry| entry.node_id == peer && (entry.ssh.is_some() || entry.url.is_some()))
    {
        bail!("Agent configuration is available only to paired execution nodes");
    }
    Ok(())
}

pub(super) fn serve(hub: &Hub, peer: &str) -> Result<Value> {
    require_execution_peer(hub, peer)?;
    let row = agents::local_execution_document(hub)?;
    let snapshot = agents::execution_configuration(&row["value"])?;
    let response = json!({"node_id":hub.node_id(),"revision":row["revision"],"value":snapshot});
    // Leave room for the response's link framing.
    if serde_json::to_vec(&response)?.len() > 120 * 1024 {
        bail!("Agent configuration exceeds the SSH link limit");
    }
    Ok(response)
}

pub(super) fn serve_delegation(
    hub: &Hub,
    peer: &str,
    offset: Option<usize>,
    revision: Option<u64>,
) -> Result<Value> {
    require_execution_peer(hub, peer)?;
    let mut response = match offset {
        Some(offset) => delegation_roles::page(hub, offset, revision)?,
        None if revision.is_none() => json!({
            "prompt": integrations::settings(hub)?.delegation_trigger_prompt,
            "default_prompt": integrations::DEFAULT_DELEGATION_TRIGGER_PROMPT,
            "auto_scope": integrations::delegation_auto_scope(hub)?,
        }),
        None => bail!("unexpected delegation policy revision"),
    };
    response["node_id"] = json!(hub.node_id());
    if serde_json::to_vec(&response)?.len() > 120 * 1024 {
        bail!("Delegation configuration exceeds the SSH link limit");
    }
    Ok(response)
}

pub(super) async fn request_delegation(
    hub: &Arc<Hub>,
    controller: &str,
    offset: Option<usize>,
    revision: Option<u64>,
) -> Result<Value> {
    let response = hub.workspace(controller, Command::DelegationConfiguration { offset, revision })
        .await.context("cannot read delegation settings from the controlling Kode backend")?;
    if response["node_id"] != controller {
        bail!("invalid delegation configuration from controlling node");
    }
    Ok(response)
}

/// Never fall back to a retired registry for a new launch. A worker reads the
/// latest configuration and overlays only its own session bindings.
pub(crate) async fn document(hub: &Arc<Hub>) -> Result<Value> {
    let Some(controller) = node(hub)? else {
        return agents::local_execution_document(hub);
    };
    let remote = hub.workspace(&controller, Command::AgentConfiguration).await
        .context("cannot read Agent configuration from the controlling Kode backend; reconnect it or update both hosts")?;
    if remote["node_id"] != controller || !remote["value"]["profiles"].is_array() {
        bail!("invalid Agent configuration from controlling node");
    }
    let mut row = hub.store.document("agents")?;
    row["authority_node_id"] = json!(controller);
    let mut configuration = remote["value"].clone();
    configuration["bindings"] = row["value"]["bindings"].take();
    row["value"] = configuration;
    Ok(row)
}

pub(super) fn bindings(hub: &Hub) -> Result<Value> {
    let row = hub.store.document("agents")?;
    Ok(
        json!({"revision":row["revision"],"value":row["value"]["bindings"],"authority_node_id":node(hub)?}),
    )
}

fn attach_binding_keys(value: &mut Value) {
    let ids = value["desktop_ids"].take();
    // Old DSH bindings store a profile ID only. Recover their desktop key
    // from the execution node's original mapping before loading new profiles.
    for binding in value["bindings"]
        .as_object_mut()
        .into_iter()
        .flat_map(|rows| rows.values_mut())
    {
        if binding["backendKey"].is_null() {
            if let Some(key) = binding["profile"]["id"]
                .as_str()
                .and_then(|id| ids[id].as_str())
            {
                binding["backendKey"] = json!(key);
            }
        }
    }
    value["desktop_ids"] = ids;
}

pub(super) fn save_bindings(hub: &Hub, revision: u64, bindings: Value) -> Result<Value> {
    let _guard = hub.gate.lock();
    if !bindings.is_object() {
        bail!("invalid Agent bindings");
    }
    let mut row = hub.store.document("agents")?;
    row["value"]["bindings"] = bindings;
    let saved = hub
        .store
        .save_document("agents", revision, row["value"].take())?;
    agents::refresh_launch_catalog(hub)?;
    Ok(json!({"revision":saved["revision"],"value":saved["value"]["bindings"]}))
}
