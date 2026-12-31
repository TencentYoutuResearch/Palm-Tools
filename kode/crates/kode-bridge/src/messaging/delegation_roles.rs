//! Owner-configured choices for agent-created sessions. The session-facing
//! catalog excludes the Agent registry's private launch data.
use super::{agent_authority, bots, model::valid_id, Hub};
use anyhow::{bail, Context, ensure, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashSet},
    sync::Arc,
};

pub(super) const KEY: &str = "delegation-roles";
const MAX_ROLES: usize = 64;
const PAGE_SIZE: usize = 16;

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum TargetKind {
    #[default]
    Agent,
    Bot,
}

impl TargetKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Agent => "agent",
            Self::Bot => "bot",
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum BotSessionMode {
    #[default]
    Child,
    Main,
}

impl BotSessionMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Child => "child",
            Self::Main => "main",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            "child" => Some(Self::Child),
            "main" => Some(Self::Main),
            _ => None,
        }
    }
}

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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_kind: Option<TargetKind>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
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
    pub bot_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_session_mode: Option<BotSessionMode>,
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

impl Role {
    pub fn effective_target_kind(&self) -> TargetKind {
        self.target_kind.unwrap_or(TargetKind::Agent)
    }

    pub fn effective_bot_session_mode(&self) -> BotSessionMode {
        self.bot_session_mode.unwrap_or(BotSessionMode::Child)
    }

    /// Clear target-incompatible fields so bot roles never serialize stale
    /// agent/model fields and agent roles never carry bot fields.
    pub fn sanitize(&mut self) {
        match self.effective_target_kind() {
            TargetKind::Bot => {
                self.profile_id.clear();
                self.model = None;
                self.reasoning_effort = None;
                self.fast = None;
                self.model_config = None;
            }
            TargetKind::Agent => {
                self.bot_id = None;
                self.bot_session_mode = None;
            }
        }
    }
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
    let mut doc: Document = if value.is_array() {
        Document { version: 1, roles: serde_json::from_value(value.clone())? }
    } else {
        serde_json::from_value(value.clone())?
    };
    ensure!(doc.version == 1, "unsupported delegation roles version");
    for role in &mut doc.roles {
        role.sanitize();
    }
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
        ensure!(text_ok(&role.name, 80, false), "invalid role name");
        ensure!(
            text_ok(&role.description, 1000, true),
            "invalid role description"
        );
        match role.effective_target_kind() {
            TargetKind::Bot => {
                ensure!(
                    role.bot_id.as_deref().is_some_and(valid_id),
                    "bot delegation role requires a valid botId"
                );
            }
            TargetKind::Agent => {
                ensure!(valid_id(&role.profile_id), "invalid Agent profile ID");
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
        }
    }
    Ok(())
}

/// Validate bot-targeted roles against the current partner roster:
/// - forbid delegating to the owning partner itself (`ERR_SELF_DELEGATION`);
/// - forbid saving enabled/new/changed roles pointing at a missing/deleted
///   partner (`ERR_BOT_UNAVAILABLE`), never silently degrading.
pub(super) fn validate_bot_references(
    roles: &[Role],
    roster: &bots::Roster,
    owner_bot_id: Option<&str>,
    previous: Option<&[Role]>,
) -> Result<()> {
    for role in roles {
        if role.effective_target_kind() != TargetKind::Bot {
            continue;
        }
        let target_id = role.bot_id.as_deref().unwrap_or_default();
        if owner_bot_id.is_some_and(|owner| !owner.is_empty() && owner == target_id) {
            bail!(
                "cannot delegate role '{}' to partner itself (ERR_SELF_DELEGATION)",
                role.id
            );
        }
        let disabling_existing = !role.enabled
            && previous.is_some_and(|prev| {
                prev.iter().any(|old| {
                    old.id == role.id
                        && old.effective_target_kind() == TargetKind::Bot
                        && old.bot_id.as_deref() == Some(target_id)
                })
            });
        if !disabling_existing && !roster.bots.iter().any(|bot| bot.id == target_id) {
            bail!(
                "target partner '{target_id}' is deleted or unavailable (ERR_BOT_UNAVAILABLE)"
            );
        }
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

pub(crate) async fn enabled(hub: &Arc<Hub>, bot: Option<&super::bots::Bot>) -> Result<Vec<Role>> {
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
    let (_, roster) = bots::roster(hub)?;
    let mut rows = Vec::new();
    for mut role in roles {
        role.sanitize();
        match role.effective_target_kind() {
            TargetKind::Bot => {
                let bot_id = role.bot_id.as_deref().unwrap_or_default();
                let is_self = bot.is_some_and(|owner| owner.id == bot_id);
                let target = roster.bots.iter().find(|candidate| candidate.id == bot_id);
                let bot_status = if !is_self && target.is_some() {
                    "available"
                } else {
                    "unavailable"
                };
                let mut row = json!({
                    "id": role.id,
                    "name": role.name,
                    "description": role.description,
                    "target_kind": "bot",
                    "bot_id": bot_id,
                    "bot_session_mode": role.effective_bot_session_mode().as_str(),
                    "bot_status": bot_status,
                });
                if let Some(target) = target {
                    row["bot_name"] = json!(target.name);
                }
                if let Some(ceiling) = &role.permission_ceiling {
                    row["permissionCeiling"] = json!(ceiling);
                }
                if let Some(read_only) = role.read_only {
                    row["readOnly"] = json!(read_only);
                }
                if let Some(max_depth) = role.max_depth {
                    row["maxDepth"] = json!(max_depth);
                }
                if let Some(max_children) = role.max_children {
                    row["maxChildren"] = json!(max_children);
                }
                rows.push(row);
            }
            TargetKind::Agent => {
                let profile = profiles
                    .into_iter()
                    .flatten()
                    .find(|p| p["id"] == role.profile_id);
                let name = profile
                    .and_then(|p| p["name"].as_str())
                    .or_else(|| match role.profile_id.as_str() {
                        "builtin-codex" => Some("Codex"),
                        "builtin-dsh" => Some("DeepSeek Harness"),
                        "builtin-claude" => Some("Claude Code"),
                        "builtin-codebuddy" => Some("CodeBuddy"),
                        "builtin-gemini" => Some("Gemini CLI"),
                        "builtin-opencode" => Some("OpenCode"),
                        "builtin-kimi" => Some("Kimi Code"),
                        "builtin-cursor" => Some("Cursor"),
                        "builtin-antigravity" => Some("Antigravity"),
                        _ => None,
                    });
                if let Some(name) = name {
                    let mut row = serde_json::to_value(role)?;
                    if let Some(map) = row.as_object_mut() {
                        map.remove("enabled");
                        map.remove("targetKind");
                        map.remove("botId");
                        map.remove("botSessionMode");
                    }
                    row["target_kind"] = json!("agent");
                    row["agent"] = json!(name);
                    rows.push(row);
                }
            }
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

    #[test]
    fn bot_target_role_round_trips_sanitizes_agent_fields_and_rejects_fallback() {
        let parse = |row: &Value| validate(&json!({"version":1, "roles":[row]}));
        // Legacy role without targetKind defaults to Agent and round-trips identically.
        let legacy = json!({"id":"review", "name":"Review", "description":"Check code", "profileId":"builtin-codex", "enabled":true});
        let parsed = parse(&legacy).unwrap();
        assert_eq!(parsed[0].effective_target_kind(), TargetKind::Agent);
        assert_eq!(json!(parsed[0]), legacy);

        // Bot target role with explicit child/main modes and default child mode.
        let bot_role = json!({
            "id": "design-review",
            "name": "UI 走查",
            "description": "检查交互与对比度",
            "targetKind": "bot",
            "botId": "bot_design_01",
            "botSessionMode": "main",
            "maxDepth": 2,
            "enabled": true
        });
        let parsed_bot = parse(&bot_role).unwrap();
        assert_eq!(parsed_bot[0].effective_target_kind(), TargetKind::Bot);
        assert_eq!(parsed_bot[0].effective_bot_session_mode(), BotSessionMode::Main);
        assert_eq!(json!(parsed_bot[0]), bot_role);

        // Stale agent fields on a bot role are cleared on sanitize/serialize.
        let noisy_bot = json!({
            "id": "design-clean",
            "name": "UI",
            "description": "Clean",
            "targetKind": "bot",
            "botId": "bot_design_01",
            "profileId": "builtin-codex",
            "model": "gpt-5.3-codex",
            "reasoningEffort": "high",
            "fast": true,
            "modelConfig": {"context": "256k"},
            "enabled": true
        });
        let cleaned = parse(&noisy_bot).unwrap();
        assert_eq!(cleaned[0].effective_bot_session_mode(), BotSessionMode::Child);
        let serialized = json!(cleaned[0]);
        for stale in ["profileId", "model", "reasoningEffort", "fast", "modelConfig"] {
            assert!(serialized.get(stale).is_none(), "stale {stale} leaked into bot role");
        }

        // Missing/invalid botId, invalid botSessionMode, and forbidden fallback field all fail.
        for bad in [
            json!({"id":"b1","name":"B","description":"D","targetKind":"bot","enabled":true}),
            json!({"id":"b2","name":"B","description":"D","targetKind":"bot","botId":"bad id!","enabled":true}),
            json!({"id":"b3","name":"B","description":"D","targetKind":"bot","botId":"bot_1","botSessionMode":"queue","enabled":true}),
            json!({"id":"b4","name":"B","description":"D","targetKind":"bot","botId":"bot_1","fallback":{"profileId":"builtin-codex"},"enabled":true}),
            json!({"id":"a1","name":"A","description":"D","profileId":"builtin-codex","fallback":"none","enabled":true}),
        ] {
            assert!(parse(&bad).is_err(), "expected validation failure for {bad}");
        }
    }

    #[test]
    fn validate_bot_references_enforces_self_delegation_and_availability() {
        let mut roster = bots::Roster::default();
        let make_bot = |id: &str, name: &str| {
            serde_json::from_value::<bots::Bot>(json!({
                "id": id,
                "name": name,
                "backend_key": "claude",
            }))
            .unwrap()
        };
        roster.bots.push(make_bot("bot_arch", "主架构师"));
        roster.bots.push(make_bot("bot_design", "小艺"));

        let role_to = |id: &str, target: &str, enabled: bool| {
            validate(&json!({"version":1, "roles":[{
                "id": id, "name": id, "description": "desc",
                "targetKind": "bot", "botId": target, "enabled": enabled
            }]}))
            .unwrap()
        };

        // Valid target bot succeeds.
        let ok_roles = role_to("r1", "bot_design", true);
        validate_bot_references(&ok_roles, &roster, Some("bot_arch"), None).unwrap();

        // Self-delegation fails with ERR_SELF_DELEGATION.
        let self_roles = role_to("self-r", "bot_arch", true);
        let err = validate_bot_references(&self_roles, &roster, Some("bot_arch"), None)
            .unwrap_err()
            .to_string();
        assert!(err.contains("ERR_SELF_DELEGATION"), "{err}");

        // Missing/deleted bot fails with ERR_BOT_UNAVAILABLE.
        let missing_roles = role_to("dead-r", "bot_deleted", true);
        let err = validate_bot_references(&missing_roles, &roster, Some("bot_arch"), None)
            .unwrap_err()
            .to_string();
        assert!(err.contains("ERR_BOT_UNAVAILABLE"), "{err}");

        // Disabling an already-saved broken role is allowed, but re-enabling fails.
        let prev_broken = role_to("dead-r", "bot_deleted", true);
        let disabled_broken = role_to("dead-r", "bot_deleted", false);
        validate_bot_references(&disabled_broken, &roster, Some("bot_arch"), Some(&prev_broken))
            .unwrap();
        assert!(
            validate_bot_references(&missing_roles, &roster, Some("bot_arch"), Some(&disabled_broken))
                .unwrap_err()
                .to_string()
                .contains("ERR_BOT_UNAVAILABLE")
        );
    }
}

/// Apply a validated account configuration and its remote version atomically.
pub(super) fn load_pa_dod(store: &super::store::Store) -> Vec<kode_relay_protocol::PaDodRule> {
    match store.document("pa-dod").and_then(|doc| {
        if doc["value"].is_null() {
            return Ok(Vec::new());
        }
        Ok(serde_json::from_value(doc["value"].clone())?)
    }) {
        Ok(rules) => rules,
        Err(error) => {
            tracing::warn!(%error, "Unable to load PA DoD");
            Vec::new()
        }
    }
}

pub(crate) fn apply_pa_config(
    hub: &Hub,
    device_id: &str,
    patch: kode_relay_protocol::PaConfigSyncPatch,
) -> Result<()> {
    ensure!(patch.version > 0, "invalid PA configuration version");
    apply_pa_config_mode(hub, device_id, patch)
}

pub(super) fn apply_pa_config_mode(
    hub: &Hub,
    device_id: &str,
    patch: kode_relay_protocol::PaConfigSyncPatch,
) -> Result<()> {
    apply_pa_config_at(hub, device_id, patch, None)
}

pub(super) fn apply_pa_config_at(
    hub: &Hub, device_id: &str, patch: kode_relay_protocol::PaConfigSyncPatch, expected: Option<u64>,
) -> Result<()> {
    let _guard = hub.gate.lock();
    let key = match patch.kind.as_str() {
        "delegation-roles" => KEY,
        "pa-dod" => "pa-dod",
        _ => anyhow::bail!("unsupported PA configuration kind"),
    };
    let local = patch.version == 0;
    let version_key = if local {
        format!("pa-local-config-version:{device_id}:{key}")
    } else {
        format!("pa-config-version:{device_id}:{key}")
    };
    let version = hub.store.document(&version_key)?;
    let previous_version = version["value"].as_i64().unwrap_or(0);
    if !local && previous_version >= patch.version {
        return Ok(());
    }
    let current = hub.store.document(key)?;
    ensure!(expected.is_none_or(|v| current["revision"].as_u64().unwrap_or(0) == v), "configuration changed during approval");
    let payload = if key == KEY {
        agent_authority::require_local_owner(hub)?;
        let roles = validate(&patch.payload)?;
        let (_, roster) = super::bots::roster(hub)?;
        let previous = all(&current)?;
        validate_bot_references(&roles, &roster, None, Some(&previous))?;
        json!({"version": 1, "roles": roles})
    } else {
        let rules: Vec<kode_relay_protocol::PaDodRule> = serde_json::from_value(patch.payload)?;
        let mut ids = std::collections::HashSet::new();
        for rule in &rules {
            ensure!(
                !rule.id.trim().is_empty() && ids.insert(&rule.id)
                    && !rule.task_type.trim().is_empty() && !rule.rule.trim().is_empty(),
                "invalid PA DoD rule"
            );
        }
        let mut merged = if patch.replace || current["value"].is_null() {
            Vec::new()
        } else {
            serde_json::from_value::<Vec<kode_relay_protocol::PaDodRule>>(current["value"].clone())?
        };
        for rule in rules {
            merged.retain(|old| old.id != rule.id);
            merged.push(rule);
        }
        serde_json::to_value(merged)?
    };
    hub.store.save_documents([
        (key, current["revision"].as_u64().unwrap_or(0), payload),
        (&version_key, version["revision"].as_u64().unwrap_or(0), json!(if local { previous_version + 1 } else { patch.version })),
    ])?;
    if key == "pa-dod" { super::pa_home::refresh_rules(hub); }
    Ok(())
}
