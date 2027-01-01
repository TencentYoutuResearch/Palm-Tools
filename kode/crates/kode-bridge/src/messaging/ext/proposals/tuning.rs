use super::*;
use crate::messaging::{bot_prompt, delegation_roles as roles};

#[derive(Serialize, Deserialize)]
pub(super) struct Route {
    pub scope: String,
    pub bot_id: Option<String>,
    #[serde(alias = "name")]
    pub role_id: Option<String>,
    #[serde(alias = "agent")]
    profile_id: Option<String>,
    model: Option<String>,
    reasoning_effort: Option<String>,
    permission_ceiling: Option<String>,
    description: Option<String>,
    enabled: Option<bool>,
    #[serde(default)]
    inherit: bool,
}

fn effort(raw: &str) -> Result<Option<String>> {
    match raw.trim() {
        "" | "default" => Ok(None),
        v if v.len() <= 64 && !v.chars().any(char::is_control) => Ok(Some(v.into())),
        _ => Err(denied("Invalid reasoning effort")),
    }
}

pub(super) fn validate_effort(hub: &Hub, key: &str, model: Option<&str>, effort: Option<&str>) -> Result<()> {
    if let (Some(model), Some(value)) = (model, effort) {
        let catalog = hub
            .ctx
            .upgrade()
            .and_then(|ctx| crate::model_discovery::cached_models(key, ctx.backends().get(key)?));
        if let Some(row) = catalog.and_then(|c| c.models.into_iter().find(|m| m.id == model)) {
            if !row.reasoning_efforts.is_empty()
                && !row.reasoning_efforts.iter().any(|e| e == value)
            {
                return Err(denied("Unsupported reasoning effort for model"));
            }
        }
    }
    Ok(())
}

pub(super) fn partner(hub: &Hub, bot: &mut Bot, change: &Evolution) -> Result<bool> {
    let Evolution::TunePartnerConfig {
        model,
        backend_key,
        tagline,
        persona,
        permission_ceiling,
        reasoning_effort,
        ..
    } = change
    else {
        return Err(denied("Expected partner change"));
    };
    let mut high = false;
    if let Some(mode) = permission_ceiling {
        let rank = |s: &str| {
            bots::PERMISSION_MODES
                .iter()
                .position(|m| *m == s)
                .ok_or_else(|| denied("Invalid ceiling"))
        };
        high = rank(mode)? > rank(&bot.permission_ceiling)?;
        bot.permission_ceiling = mode.clone();
    }
    if let Some(text) = persona {
        if text.trim().is_empty() || text.len() > 16000 || text.contains("kode:bot-persona:") {
            return Err(denied("Invalid persona"));
        }
        bot.persona =
            bot_prompt::merge_managed_block(Some(&bot.persona), &bot_prompt::agents_block(text));
    }
    if let Some(v) = reasoning_effort {
        bot.reasoning_effort = effort(v)?;
    }
    if let Some(v) = backend_key {
        bot.backend_key = v.clone();
    }
    if model.is_some() {
        bot.model = model.clone();
    }
    if tagline.is_some() {
        bot.tagline = tagline.clone();
    }
    validate_effort(
        hub,
        &bot.backend_key,
        bot.model.as_deref(),
        bot.reasoning_effort.as_deref(),
    )?;
    Ok(high)
}

impl Route {
    // Resolve again under the approval gate. Never persist a caller-supplied registry or role list.
    pub(super) fn run(&self, hub: &Hub, approval: Option<(&str, Option<&str>)>) -> Result<String> {
        let doc = hub.store.document(roles::KEY)?;
        let version = bots::roster(hub)?.0;
        let mut bot = match (self.scope.as_str(), &self.bot_id) {
            ("global", None) => None,
            ("bot", Some(id)) => Some(bots::resolve(hub, id)?.0),
            _ => return Err(denied("Expected global scope or bot scope with bot_id")),
        };
        let mut config = match bot.as_ref().and_then(|b| b.delegation.clone()) {
            Some(c) => c,
            None => bots::BotDelegation {
                roles: roles::all(&doc)?,
                ..Default::default()
            },
        };
        let mut target = String::new();
        if self.inherit {
            if bot.is_none()
                || self.role_id.is_some()
                || self.enabled.is_some()
                || self.profile_id.is_some()
                || self.model.is_some()
                || self.description.is_some()
                || self.reasoning_effort.is_some()
                || self.permission_ceiling.is_some()
            {
                return Err(denied("inherit requires only bot scope and bot_id"));
            }
        } else {
            let key = self
                .role_id
                .as_deref()
                .ok_or_else(|| denied("Missing role_id"))?;
            let mut matches = config
                .roles
                .iter_mut()
                .filter(|r| r.id == key || r.name == key);
            let role = matches.next().ok_or_else(|| denied("Unknown role"))?;
            if matches.next().is_some() {
                return Err(denied("Ambiguous role"));
            }
            target = role.id.clone();
            if role.effective_target_kind() == roles::TargetKind::Agent {
                let registry = hub.store.document("agents")?;
                let requested = self.profile_id.as_ref().unwrap_or(&role.profile_id);
                let mut profiles = registry["value"]["profiles"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|p| p["id"] == requested.as_str() || p["name"] == requested.as_str());
                let profile = profiles
                    .next()
                    .ok_or_else(|| denied("Unregistered Agent profile"))?;
                if profiles.next().is_some() {
                    return Err(denied("Ambiguous Agent profile"));
                }
                let id = profile["id"]
                    .as_str()
                    .ok_or_else(|| denied("Invalid profile"))?;
                if role.profile_id != id || self.model.is_some() {
                    role.model_config = None;
                    role.fast = None;
                    role.reasoning_effort = None;
                }
                if role.profile_id != id {
                    role.model = None;
                }
                role.profile_id = id.into();
                if self.model.is_some() {
                    role.model = self.model.clone();
                }
                if let Some(v) = &self.reasoning_effort {
                    role.reasoning_effort = effort(v)?;
                }
                validate_effort(
                    hub,
                    registry["value"]["desktop_ids"][id].as_str().unwrap_or(id),
                    role.model.as_deref(),
                    role.reasoning_effort.as_deref(),
                )?;
            } else if self.profile_id.is_some()
                || self.model.is_some()
                || self.reasoning_effort.is_some()
            {
                return Err(denied("Cannot retarget a bot role to an Agent"));
            }
            if let Some(v) = &self.description {
                role.description = v.clone();
            }
            if let Some(v) = self.enabled {
                role.enabled = v;
                if v {
                    config.enabled = Some(true);
                }
            }
            if self.permission_ceiling.is_some() {
                role.permission_ceiling = self.permission_ceiling.clone();
            }
            roles::validate_roles(&config.roles)?;
        }
        if let Some((id, evidence)) = approval {
            if let Some(mut bot) = bot.take() {
                let delegation = (!self.inherit).then_some(config);
                apply_partner_delegation(hub, id, &mut bot, version, delegation, evidence)?;
            } else {
                let mut rev = trial(hub, id, roles::KEY, &target, doc["value"].clone())?;
                roles::apply_pa_config_at(
                    hub,
                    hub.node_id(),
                    kode_relay_protocol::PaConfigSyncPatch {
                        kind: roles::KEY.into(),
                        replace: true,
                        version: 0,
                        payload: json!(config.roles),
                    },
                    Some(doc["revision"].as_u64().unwrap_or_default()),
                )?;
                rev.payload = json!({"version":1,"roles":config.roles});
                save_revision(hub, &rev)?;
            }
        }
        Ok(target)
    }
}

pub(super) fn apply_partner_delegation(
    hub: &Hub, id: &str, bot: &mut Bot, version: u64,
    delegation: Option<bots::BotDelegation>, evidence: Option<&str>,
) -> Result<()> {
    let delegation = bots::validate_delegation_update(hub, bot, version, delegation)?;
    let before = json!(bot.delegation);
    let after = json!(delegation);
    let mut revision = trial(hub, id, "partner_delegation", &bot.id, before.clone())?;
    let prepared_here = revision.payload.is_null();
    if prepared_here {
        revision.payload = json!({
            "delegation": after, "target_bot_id": bot.id,
            "target_bot_name": bot.name, "reason": evidence,
        });
        save_revision(hub, &revision)?;
    } else if revision.lifecycle == PaRevisionLifecycle::Reverted
        || revision.payload["delegation"] != after
        || revision.payload["reason"] != json!(evidence)
        || (revision.prior_value.as_ref().unwrap_or(&Value::Null) != &before && before != after)
    {
        return Err(Error(StatusCode::CONFLICT, "Delegation revision changed".into()));
    }
    if before != after {
        bot.delegation = delegation;
        apply_with_compensation(hub, id, prepared_here, || bots::replace_at(hub, bot.clone(), version))?;
    }
    revision.lifecycle = PaRevisionLifecycle::Validated;
    save_revision(hub, &revision)
}

fn apply_with_compensation(
    hub: &Hub, id: &str, prepared_here: bool, apply: impl FnOnce() -> anyhow::Result<()>,
) -> Result<()> {
    if let Err(error) = apply() {
        if prepared_here {
            hub.ext.store.delete_state(&format!("{REVISION_PREFIX}{id}"))?;
        }
        return Err(error.into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn pa_delegation_write_failure_discards_prepared_revision() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "delegation-rollback".into());
        let hub = Hub::open(
            crate::messaging::Config {
                node_id: "delegation-rollback".into(), database: dir.path().join("db"), peers: vec![],
            }, &ctx,
        ).unwrap();
        let id = "failed-delegation-edit";
        let mut revision = trial(&hub, id, "partner_delegation", "test-bot", Value::Null).unwrap();
        revision.payload = json!({"delegation":{"roles":[]}});
        save_revision(&hub, &revision).unwrap();
        assert!(apply_with_compensation(&hub, id, true, || Err(bots::RevisionConflict.into())).is_err());
        assert!(!revisions(&hub).unwrap().iter().any(|row| row.revision_id == id));
    }
}
