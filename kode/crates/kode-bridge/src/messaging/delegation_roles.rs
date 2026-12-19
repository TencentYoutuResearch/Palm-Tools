//! Owner-configured choices for agent-created sessions. The session-facing
//! catalog excludes the Agent registry's private launch data.
use super::{agent_authority, model::valid_id, Hub};
use anyhow::{Context, ensure, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashSet},
    sync::Arc,
};

pub(super) const KEY: &str = "delegation-roles";
const MAX_ROLES: usize = 64;
const PAGE_SIZE: usize = 16;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Document {
    version: u32,
    roles: Vec<Role>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Role {
    pub id: String,
    pub name: String,
    pub description: String,
    pub profile_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fast: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_config: Option<BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_ceiling: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub read_only: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_depth: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_children: Option<u16>,
    pub enabled: bool,
}

// Match DSH model-config.js, including JavaScript's UTF-16 length limit.
pub(super) fn valid_model_config(config: &BTreeMap<String, String>) -> bool {
    config.iter().all(|(key, value)| {
        key.len() <= 128
            && key.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
            && key.bytes().all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
            && (1..=256).contains(&value.encode_utf16().count())
            && !value.chars().any(char::is_control)
    })
}

fn text_ok(text: &str, max: usize, multiline: bool) -> bool {
    !text.trim().is_empty()
        && text == text.trim()
        && text.chars().count() <= max
        && !text
            .chars()
            .any(|c| c.is_control() && !(multiline && matches!(c, '\n' | '\r' | '\t')))
}

pub(super) fn validate(value: &Value) -> Result<Vec<Role>> {
    let doc: Document = serde_json::from_value(value.clone())?;
    ensure!(doc.version == 1, "unsupported delegation roles version");
    validate_roles(&doc.roles)?;
    Ok(doc.roles)
}

pub(super) fn validate_roles(roles: &[Role]) -> Result<()> {
    ensure!(
        roles.len() <= MAX_ROLES,
        "at most 64 delegation roles are allowed"
    );
    let mut ids = HashSet::new();
    for role in roles {
        ensure!(role.permission_ceiling.as_deref().is_none_or(|mode| super::bots::PERMISSION_MODES.contains(&mode)), "invalid role permissionCeiling");
        ensure!(role.max_depth.is_none_or(|depth| (1..=8).contains(&depth)), "role maxDepth must be 1..=8");
        ensure!(role.max_children.is_none_or(|count| (1..=64).contains(&count)), "role maxChildren must be 1..=64");
        ensure!(
            valid_id(&role.id) && ids.insert(&role.id),
            "invalid or duplicate delegation role ID"
        );
        ensure!(valid_id(&role.profile_id), "invalid Agent profile ID");
        ensure!(text_ok(&role.name, 80, false), "invalid role name");
        ensure!(
            text_ok(&role.description, 1000, true),
            "invalid role description"
        );
        ensure!(
            role.model.as_deref().is_none_or(|m| text_ok(m, 256, false)),
            "invalid role model"
        );
        ensure!(
            role.reasoning_effort
                .as_deref()
                .is_none_or(|e| role.model.is_some() && text_ok(e, 64, false)),
            "reasoning effort requires a model and a valid effort ID"
        );
        ensure!(role.fast.is_none() || role.model.is_some(), "Fast requires a model");
        ensure!(
            role.model_config.as_ref().is_none_or(|config| role.model.is_some() && valid_model_config(config)),
            "modelConfig requires a model and valid model options"
        );
    }
    Ok(())
}

// Page by revision so a large catalog fits in peer frames without mixing edits.
pub(super) fn page(hub: &Hub, offset: usize, revision: Option<u64>) -> Result<Value> {
    let document = hub.store.document(KEY)?;
    let current = document["revision"].as_u64().context("missing delegation roles revision")?;
    ensure!(
        revision.map_or(offset == 0, |expected| expected == current),
        "delegation roles changed while reading; try again"
    );
    let value = &document["value"];
    if value.is_null() && offset == 0 {
        return Ok(json!({"revision": current, "roles": null}));
    }
    let rows = value["roles"].as_array().context("invalid delegation roles")?;
    ensure!(offset <= rows.len() && rows.len() <= MAX_ROLES, "invalid delegation roles page");
    let end = (offset + PAGE_SIZE).min(rows.len());
    Ok(json!({"revision": current, "roles": &rows[offset..end], "next": (end < rows.len()).then_some(end)}))
}

pub(super) async fn document(hub: &Arc<Hub>) -> Result<Value> {
    let Some(controller) = agent_authority::node(hub)? else {
        return hub.store.document(KEY);
    };
    let mut roles = Vec::new();
    let mut revision = None;
    loop {
        let page = agent_authority::request_delegation(hub, &controller, Some(roles.len()), revision).await?;
        let current = page["revision"].as_u64().context("missing delegation roles revision")?;
        ensure!(revision.is_none_or(|expected| current == expected), "delegation roles changed while reading; try again");
        if roles.is_empty() && page.get("roles").is_some_and(Value::is_null) {
            return Ok(json!({"revision": current, "value": null}));
        }
        let rows = page["roles"].as_array().context("invalid delegation roles page")?;
        ensure!(rows.len() <= PAGE_SIZE && roles.len() + rows.len() <= MAX_ROLES, "invalid delegation roles page length");
        roles.extend(rows.iter().cloned());
        if page["next"].is_null() {
            let value = json!({"version": 1, "roles": roles});
            validate(&value)?;
            return Ok(json!({"revision": current, "value": value}));
        }
        ensure!(
            !rows.is_empty() && page["next"].as_u64() == Some(roles.len() as u64) && roles.len() < MAX_ROLES,
            "invalid delegation roles page cursor"
        );
        revision = Some(current);
    }
}

pub(super) fn all(document: &Value) -> Result<Vec<Role>> {
    let value = &document["value"];
    if value.is_null() {
        return Ok(Vec::new());
    }
    validate(value)
}

pub(super) async fn enabled(hub: &Arc<Hub>, bot: Option<&super::bots::Bot>) -> Result<Vec<Role>> {
    if let Some(config) = bot.and_then(|bot| bot.delegation.as_ref()) {
        if config.enabled == Some(false) {
            return Ok(Vec::new());
        }
        return Ok(config.roles.iter().filter(|role| role.enabled).cloned().collect());
    }
    Ok(all(&document(hub).await?)?.into_iter().filter(|role| role.enabled).collect())
}

/// Match the DSH settings projection. Never return runtime paths, args, or env.
pub(super) async fn catalog(hub: &Arc<Hub>, bot: Option<&super::bots::Bot>) -> Result<Vec<Value>> {
    let roles = enabled(hub, bot).await?;
    if roles.is_empty() {
        return Ok(Vec::new());
    }
    let agents = agent_authority::document(hub).await?["value"].take();
    let profiles = agents["profiles"].as_array();
    let mut rows = Vec::new();
    for role in roles {
        let profile = profiles
            .into_iter()
            .flatten()
            .find(|p| p["id"] == role.profile_id);
        let name =
            profile
                .and_then(|p| p["name"].as_str())
                .or_else(|| match role.profile_id.as_str() {
                    "builtin-codex" => Some("Codex"),
                    "builtin-dsh" => Some("DeepSeek Harness"),
                    "builtin-claude" => Some("Claude Code"),
                    "builtin-codebuddy" => Some("CodeBuddy"),
                    "builtin-cursor" => Some("Cursor"),
                    "builtin-antigravity" => Some("Antigravity"),
                    _ => None,
                });
        if let Some(name) = name {
            let mut row = serde_json::to_value(role)?;
            row.as_object_mut().unwrap().remove("enabled");
            row["agent"] = json!(name);
            rows.push(row);
        }
    }
    Ok(rows)
}

/// The live list still includes complete descriptions when the attached tool
/// schema is cached or the set of configured roles exceeds the inline budget.
pub(super) fn summary(roles: &[Value]) -> String {
    let mut rows = Vec::new();
    for role in roles {
        let mut entry = role.clone();
        entry["description"] = json!(role["description"]
            .as_str()
            .unwrap_or_default()
            .chars()
            .take(160)
            .collect::<String>());
        rows.push(entry);
        if serde_json::to_string(&rows).unwrap_or_default().len() > 2048 {
            rows.pop();
            break;
        }
    }
    serde_json::to_string(&rows).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn role_capabilities_round_trip_and_validate() {
        let mut row = json!({"id":"review", "name":"Review", "description":"Review changes", "profileId":"builtin-codex", "enabled":true});
        let parse = |row: &Value| validate(&json!({"version":1, "roles":[row]}));
        assert_eq!(json!(parse(&row).unwrap()[0]), row);
        row["permissionCeiling"] = json!("acceptEdits");
        row["readOnly"] = json!(false);
        row["maxDepth"] = json!(8);
        row["maxChildren"] = json!(64);
        assert_eq!(json!(parse(&row).unwrap()[0]), row);
        for (key, invalid) in [("permissionCeiling", json!("write")), ("maxDepth", json!(0)), ("maxChildren", json!(65))] {
            let mut invalid_role = row.clone();
            invalid_role[key] = invalid;
            assert!(parse(&invalid_role).is_err(), "{key}");
        }
    }

    #[test]
    fn delegation_roles_preserve_false_and_validate_dsh_options() {
        let mut role = json!({"id":"review","name":"Review","description":"Check","profileId":"cursor","enabled":true});
        let check = |row: &Value| validate(&json!({"version":1,"roles":[row]}));
        assert_eq!(json!(check(&role).unwrap()[0]), role);
        role["fast"] = json!(false);
        assert!(check(&role).is_err());
        role.as_object_mut().unwrap().remove("fast");
        role["modelConfig"] = json!({});
        assert!(check(&role).is_err());
        role["model"] = json!("grok");
        role["fast"] = json!(false);
        role["modelConfig"] = json!({"context":"256k", "a.b_c-d":"🦀".repeat(128)});
        assert_eq!(json!(check(&role).unwrap()[0]), role);
        for config in [
            json!({"_id":"x"}), json!({"a:b":"x"}), json!({("x".repeat(129)):"x"}),
            json!({"a":""}), json!({"a":"\u{0080}"}), json!({"a":"🦀".repeat(129)}),
            json!({"a":true}),
        ] {
            role["modelConfig"] = config;
            assert!(check(&role).is_err());
        }
    }
}
