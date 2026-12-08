//! Owner-configured choices for agent-created sessions. The session-facing
//! catalog excludes the Agent registry's private launch data.
use super::{model::valid_id, Hub};
use anyhow::{ensure, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;

pub(super) const KEY: &str = "delegation-roles";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Document {
    version: u32,
    roles: Vec<Role>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Role {
    pub id: String,
    pub name: String,
    pub description: String,
    pub profile_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
    pub enabled: bool,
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
    ensure!(
        doc.roles.len() <= 64,
        "at most 64 delegation roles are allowed"
    );
    let mut ids = HashSet::new();
    for role in &doc.roles {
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
    }
    Ok(doc.roles)
}

pub(super) fn enabled(hub: &Hub) -> Result<Vec<Role>> {
    let value = hub.store.document(KEY)?["value"].take();
    if value.is_null() {
        return Ok(Vec::new());
    }
    Ok(validate(&value)?
        .into_iter()
        .filter(|role| role.enabled)
        .collect())
}

/// Match the DSH settings projection. Never return runtime paths, args, or env.
pub(super) fn catalog(hub: &Hub) -> Result<Vec<Value>> {
    let roles = enabled(hub)?;
    if roles.is_empty() {
        return Ok(Vec::new());
    }
    let agents = hub.store.document("agents")?["value"].take();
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
